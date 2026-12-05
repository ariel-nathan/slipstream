/**
 * Online UI: the create/join panel, the room card in the pause menu, the
 * results footer while in a room, join/leave toasts and the
 * connection-lost screen. Styles live in online.css.
 */
import type { NetSession } from "../../net/session.ts";
import { canRestart, inviteUrl, playerCount } from "../online.ts";
import { h } from "./dom.ts";
import { kartColor } from "./minimap.ts";
import { type PauseScreen, type ResultsScreen, Screen } from "./screens.ts";
import { cleanName } from "./settings.ts";

function button(label: string, cls = "btn", primary = false) {
	return h(
		"button",
		{ class: cls, type: "button", "data-primary": primary },
		h("span", "btn-label", label),
	);
}

function setLabel(b: HTMLButtonElement, text: string) {
	const l = b.querySelector(".btn-label");
	if (l) l.textContent = text;
}

/** Copy `text`, then flash the outcome on the button for a moment. */
function copy(b: HTMLButtonElement, text: string, idle: string) {
	void navigator.clipboard?.writeText(text).then(
		() => flash(b, "Copied", idle),
		() => flash(b, "Copy failed", idle),
	);
}
function flash(b: HTMLButtonElement, text: string, idle: string) {
	b.textContent = text;
	setTimeout(() => {
		b.textContent = idle;
	}, 1400);
}

/** Title → Online: driver name, create a room, or join one by code. */
export class OnlineScreen extends Screen {
	readonly create = button("Create room", "btn btn-primary", true);
	readonly join = button("Join", "btn");
	readonly back = button("Back", "btn btn-ghost");
	readonly nameInput = h("input", {
		type: "text",
		class: "text",
		maxlength: 16,
		spellcheck: "false",
		autocomplete: "nickname",
		placeholder: "Your name",
		"aria-label": "Driver name",
	});
	readonly code = h("input", {
		type: "text",
		class: "text code-input",
		maxlength: 12,
		spellcheck: "false",
		autocomplete: "off",
		autocapitalize: "characters",
		placeholder: "CODE",
		"aria-label": "Room code",
	});
	private status = h("div", { class: "online-status", role: "status" });
	/** Connecting (setBusy): the whole form is locked. */
	private busy = false;
	/** A ranked search runs: the private room controls are locked. */
	private held = false;
	private retry: (() => void) | null = null;
	private retryBtn = h(
		"button",
		{ class: "chip-btn", type: "button" },
		"Try again",
	);

	onCreate: () => void = () => {};
	onJoin: (code: string) => void = () => {};

	constructor() {
		super("online modal", "online");
		this.el.append(
			h(
				"div",
				"panel glass",
				h("h2", "panel-title", "Race online"),
				h(
					"p",
					"online-lede",
					"Make a room, share the link, and race when everyone's ready. Up to 12 drivers; bots can fill the grid.",
				),
				h(
					"label",
					"online-field",
					h("span", "online-label", "Driver name"),
					this.nameInput,
				),
				this.create,
				h("div", "online-or", h("span", "", "or join with a code")),
				h(
					"div",
					{ class: "online-join", "data-row": "" },
					this.code,
					this.join,
				),
				this.status,
				h("div", "panel-foot", this.back),
			),
		);
		this.code.addEventListener("input", () => {
			const v = this.code.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
			if (v !== this.code.value) this.code.value = v;
			this.lock(this.busy);
		});
		this.code.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && this.code.value) this.join.click();
		});
		this.create.addEventListener("click", () => this.onCreate());
		this.join.addEventListener("click", () => {
			if (this.code.value) this.onJoin(this.code.value);
			else this.code.focus();
		});
		this.retryBtn.addEventListener("click", () => this.retry?.());
		this.join.disabled = true;
	}

	/** The name to race under ("" if the player left it blank). */
	get driverName(): string {
		const n = this.nameInput.value.trim();
		return n ? cleanName(n) : "";
	}

	setName(name: string): void {
		// The default "You" makes no sense to the other drivers.
		this.nameInput.value = name === "You" ? "" : name;
	}

	setCode(code: string): void {
		this.code.value = code;
		this.lock(this.busy);
	}

	/** Lock Create room and Join by code (while a ranked search runs). */
	hold(on: boolean): void {
		this.held = on;
		this.lock(this.busy);
	}

	/** Connecting: lock the form and say what is happening. */
	setBusy(text: string): void {
		this.lock(true);
		this.status.className = "online-status on busy";
		this.status.replaceChildren(h("i", "spinner"), text);
	}

	setError(text: string, retry: (() => void) | null): void {
		this.lock(false);
		this.retry = retry;
		this.status.className = "online-status on error";
		this.status.replaceChildren(
			h("span", "", text),
			...(retry ? [this.retryBtn] : []),
		);
		if (retry) this.retryBtn.focus({ preventScroll: true });
	}

	clear(): void {
		this.lock(false);
		this.status.className = "online-status";
		this.status.replaceChildren();
	}

	private lock(on: boolean): void {
		this.busy = on;
		const off = on || this.held;
		this.create.disabled = off;
		this.join.disabled = off || this.code.value === "";
		this.nameInput.disabled = on;
		this.code.disabled = off;
	}
}

/** Lost the server mid-race: say so, offer to reconnect or leave. */
export class LostScreen extends Screen {
	readonly reconnect = button("Reconnect", "btn btn-primary", true);
	readonly leave = button("Back to title");
	private body = h("p", "panel-body", "");
	constructor() {
		super("lost modal", "lost");
		this.el.append(
			h(
				"div",
				"panel glass",
				h("h2", "panel-title", "Disconnected"),
				this.body,
				h("div", "stack lost-actions", this.reconnect, this.leave),
			),
		);
	}
	setRoom(code: string): void {
		this.body.textContent = `The connection to room ${code} dropped. The server may have restarted or gone offline.`;
	}
}

/** Room code, invite link and who's in, for the pause menu. */
class RoomCard {
	readonly el = h("div", "room-card");
	private code = h("span", "room-code");
	private copyBtn = h(
		"button",
		{ class: "chip-btn", type: "button" },
		"Copy link",
	);
	private count = h("span", "room-count");
	private list = h("div", "room-players");
	private note = h("p", "room-note", "");
	private sig = "";
	private room = "";

	constructor() {
		this.el.append(
			h(
				"div",
				"room-head",
				h("span", "room-label", "Room"),
				this.code,
				this.copyBtn,
			),
			h("div", "room-sub", this.count),
			this.list,
			this.note,
		);
		this.copyBtn.addEventListener("click", () =>
			copy(this.copyBtn, inviteUrl(this.room), "Copy link"),
		);
	}

	update(code: string, s: NetSession, myName: string): void {
		this.room = code;
		const me = s.spectating ? -1 : s.localKart;
		const meWaiting = s.spectating ? s.spectators.indexOf(myName) : -1;
		const humans = playerCount(s);
		const sig = `${code}|${me}|${meWaiting}|${s.roster.map((r) => `${r.name}:${r.bot}`).join(",")}|${s.spectators.join(",")}|${canRestart(s)}`;
		if (sig === this.sig) return;
		this.sig = sig;
		this.code.textContent = code;
		// Bots (empty seats, or a player who left mid-race) are only counted.
		const bots = s.roster.filter((r) => r.bot).length;
		this.count.textContent = `${humans} ${humans === 1 ? "player" : "players"} · ${bots} ${bots === 1 ? "bot" : "bots"}`;
		const chips: HTMLElement[] = [];
		s.roster.forEach((r, i) => {
			if (r.bot) return;
			chips.push(this.chip(r.name, i, i === me ? "you" : ""));
		});
		s.spectators.forEach((name, i) => {
			chips.push(
				this.chip(name, -1, i === meWaiting ? "you · next race" : "next race"),
			);
		});
		this.list.replaceChildren(...chips);
		this.note.textContent = s.lobby
			? "Friends who join mid-race watch, then meet you in the lobby."
			: !canRestart(s)
				? "The race keeps going while this menu is open."
				: s.spectators.length > (meWaiting >= 0 ? 1 : 0)
					? "Restart to bring everyone waiting into the race."
					: "Friends who join mid-race watch until the next start.";
	}

	private chip(name: string, kart: number, tag: string) {
		return h(
			"span",
			{ class: `room-chip${tag.startsWith("you") ? " me" : ""}` },
			h("i", {
				class: "dot",
				style: kart >= 0 ? `background:${kartColor(kart)}` : "",
			}),
			name,
			...(tag ? [h("em", "", tag)] : []),
		);
	}
}

/**
 * Online dressing for the pause and results screens: the room card, "Leave
 * room" instead of "Quit to title", and restart buttons only when the
 * server's rule allows them (nobody else racing). Off when `code` is null.
 */
export class RoomMenus {
	private card = new RoomCard();
	private next = h("div", "room-next");
	private pauseTitle: HTMLElement | null;
	private code: string | null = null;

	constructor(
		private pause: PauseScreen,
		private results: ResultsScreen,
	) {
		this.pauseTitle = pause.el.querySelector(".panel-title");
		pause.el.querySelector(".stack")?.before(this.card.el);
		results.el.querySelector(".panel-foot")?.prepend(this.next);
		this.set(null);
	}

	set(code: string | null): void {
		this.code = code;
		const on = code !== null;
		this.card.el.hidden = !on;
		this.next.hidden = !on;
		if (this.pauseTitle) this.pauseTitle.hidden = on;
		setLabel(this.pause.quit, on ? "Leave room" : "Quit to title");
		setLabel(this.results.title, on ? "Leave room" : "Title");
		// The editor is solo only (the room owns the track).
		this.pause.remix.hidden = on;
		this.results.remix.hidden = on;
		if (!on) {
			setLabel(this.pause.restart, "Restart race");
			this.pause.restart.hidden = false;
			this.results.again.hidden = false;
			this.results.newTrack.hidden = false;
		}
	}

	/** `myName`: the local player's name (finds "you" among spectators). */
	update(s: NetSession, myName: string): void {
		if (this.code === null) return;
		const restart = canRestart(s);
		// Lobby rooms: "restart" ends the race and takes everyone to the lobby.
		const lobby = s.lobby !== null;
		this.pause.restart.hidden = !restart;
		setLabel(this.pause.restart, lobby ? "End race" : "Restart race");
		this.results.again.hidden = lobby || !restart;
		this.results.newTrack.hidden = lobby || !restart;
		if (this.pause.visible) this.card.update(this.code, s, myName);
		const secs = Math.ceil(s.nextRaceIn);
		let next =
			s.nextRaceIn < 0
				? ""
				: s.lobby?.kind === "ranked"
					? "Match over · your new rating comes up next"
					: lobby
						? `Back to the lobby in ${secs}`
						: `Next race in ${secs}`;
		const waiting = s.spectators;
		if (next && !lobby && waiting.length === 1)
			next += ` · ${waiting[0]} joins`;
		else if (next && !lobby && waiting.length > 1)
			next += ` · ${waiting.length} players join`;
		this.next.textContent = next;
	}
}

/** "Mika joined" / "Mika left" while in a room. */
export class RoomToasts {
	readonly el = h("div", { class: "toasts", "aria-live": "polite" });
	private last: string[] | null = null;

	reset(): void {
		this.last = null;
		this.el.replaceChildren();
	}

	observe(names: string[]): void {
		const prev = this.last;
		this.last = names;
		if (!prev) return;
		const left = [...prev];
		const joined: string[] = [];
		for (const n of names) {
			const i = left.indexOf(n);
			if (i >= 0) left.splice(i, 1);
			else joined.push(n);
		}
		for (const n of joined) this.toast(`${n} joined`);
		for (const n of left) this.toast(`${n} left`);
	}

	private toast(text: string): void {
		const t = h("div", "toast glass", text);
		this.el.append(t);
		setTimeout(() => t.classList.add("out"), 2800);
		setTimeout(() => t.remove(), 3300);
	}
}

/** Humans in the room by name (racing, then waiting), for RoomToasts. */
export function humanNames(s: NetSession): string[] {
	if (s.lobby) return s.lobby.members.map((m) => m.name);
	return [
		...s.roster.filter((r) => !r.bot).map((r) => r.name),
		...s.spectators,
	];
}
