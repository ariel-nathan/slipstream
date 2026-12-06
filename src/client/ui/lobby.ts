/**
 * The pre-race lobby of an online room: code and invite link, who's in
 * (colour, ping, ready, host), the next race's settings (the host edits
 * them, everyone else sees them live) and Ready / Start. Bots race a preview
 * of the track behind it. Styles live in online.css.
 */

import { paintCss } from "../../net/looks.ts";
import {
	type LobbyMember,
	type LobbyState,
	MAX_BOTS,
	type RoomKind,
	type RoomSettings,
	roomRules,
} from "../../net/protocol.ts";
import {
	cleanRules,
	customSeed,
	parseCode,
	type RaceRules,
	type RuleToggle,
	rollSeed,
	SPEED_CLASS_NAMES,
	sameRules,
	seedLabel,
	TIME_NAMES,
	validCode,
} from "../../sim/index.ts";
import { dailySeed } from "../daily.ts";
import { inviteUrl } from "../online.ts";
import { h } from "./dom.ts";
import { kartColor } from "./minimap.ts";
import { RULE_INFO, rulesSummary } from "./rulehud.ts";
import { Screen } from "./screens.ts";

/** What the lobby shows; built by the shell from the session each update. */
export interface LobbyView {
	code: string;
	lobby: LobbyState;
	/** This client's member id. */
	me: number;
	/** Seconds until the race starts, -1 = not counting down. */
	countdown: number;
	/** Display name of the settings' track. */
	trackName: string;
	/** The last race's replay can be watched. */
	canReplay: boolean;
}

const LAPS: number[] = [1, 2, 3, 5];
const BOTS: [number, string][] = [
	[0, "Off"],
	[3, "3"],
	[7, "7"],
	[MAX_BOTS, "Fill"],
];
/** An edit the room hasn't echoed by then was refused; show the room's. */
const DRAFT_MS = 3000;
const KIND_LABEL: Record<RoomKind, string> = {
	private: "Private room",
	casual: "Casual room",
	ranked: "Ranked room",
};

function button(label: string, cls = "btn", primary = false) {
	return h(
		"button",
		{ class: cls, type: "button", "data-primary": primary },
		h("span", "btn-label", label),
	);
}

function setLabel(b: HTMLButtonElement, text: string) {
	const l = b.querySelector(".btn-label");
	if (l && l.textContent !== text) l.textContent = text;
}

function chip(label: string) {
	return h("button", { class: "chip-btn", type: "button" }, label);
}

/** Names as a sentence: "Ada", "Ada and Bo", "Ada, Bo and Cy". */
function listNames(names: string[]): string {
	if (names.length <= 1) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function botsLabel(n: number): string {
	if (n <= 0) return "Off";
	return n >= MAX_BOTS ? "Fill" : `Up to ${n}`;
}

/** A segmented control (keyboard/pad: left/right moves the choice). */
class Seg {
	readonly el: HTMLElement;
	private btns: [number, HTMLButtonElement][] = [];
	constructor(
		label: string,
		options: [number, string][],
		onPick: (v: number) => void,
	) {
		this.el = h("div", {
			class: "seg",
			role: "radiogroup",
			"aria-label": label,
		});
		for (const [v, text] of options) {
			const b = h(
				"button",
				{ type: "button", role: "radio", "aria-checked": "false" },
				text,
			);
			b.addEventListener("click", () => {
				if (b.getAttribute("aria-checked") !== "true") onPick(v);
			});
			this.btns.push([v, b]);
			this.el.append(b);
		}
	}
	set(value: number): void {
		for (const [v, b] of this.btns)
			b.setAttribute("aria-checked", String(v === value));
	}
}

export class LobbyScreen extends Screen {
	readonly ready = button("Ready", "btn btn-primary", true);
	readonly start = button("Start now", "btn");
	readonly watch = button("Watch", "btn btn-ghost");
	readonly replay = button("Watch replay", "btn btn-ghost");
	readonly leave = chip("Leave room");

	/** Ready / not ready, or sit the next race out (watch). */
	onReady: (ready: boolean, watch: boolean) => void = () => {};
	/** Host: new settings for the next race. */
	onSettings: (s: RoomSettings) => void = () => {};
	/** Start now (host, or alone in the room). */
	onStart: () => void = () => {};

	private code = h("span", "room-code");
	private copyBtn = chip("Copy link");
	private kind = h("span", "lobby-kind");
	private count = h("span", "room-count");
	private drivers = h("div", "lobby-members");
	private watchers = h("div", "lobby-members");
	private watchHead = h("div", "section", "Watching");
	private setBy = h("span", "lobby-setby");
	private status = h("div", { class: "lobby-status", role: "status" });

	private trackNote = h("div", "row-note");
	private newTrack = chip("New track");
	private daily = chip("Today's track");
	/** Host: race a track code (from the editor) instead of a seed. */
	private paste = chip("Paste code");
	private trackCtl = h(
		"div",
		"lobby-track",
		this.newTrack,
		this.daily,
		this.paste,
	);
	private codeIn = h("input", {
		class: "lobby-code-in",
		type: "text",
		placeholder: "Track code or link",
		autocomplete: "off",
		spellcheck: "false",
		"aria-label": "Track code",
	});
	private codeUse = chip("Use");
	private codeNote = h("div", { class: "row-note", role: "status" });
	private codeRow = h(
		"div",
		"lobby-code",
		h(
			"div",
			{ class: "lobby-code-in-row", "data-row": "" },
			this.codeIn,
			this.codeUse,
		),
		this.codeNote,
	);
	private laps = new Seg(
		"Laps",
		LAPS.map((n) => [n, String(n)]),
		(laps) => this.change({ laps }),
	);
	private lapsVal = h("span", "lobby-val");
	private items = h(
		"button",
		{
			class: "switch",
			type: "button",
			role: "switch",
			"aria-label": "Items",
			"aria-checked": "true",
		},
		h("span", "knob"),
	);
	private itemsVal = h("span", "lobby-val");
	private bots = new Seg("Bots", BOTS, (bots) => this.change({ bots }));
	private botsVal = h("span", "lobby-val");
	private botsRow: HTMLElement;
	private speedClass = new Seg(
		"Speed class",
		SPEED_CLASS_NAMES.map((n, i) => [i, n]),
		(speedClass) => this.changeRules({ speedClass }),
	);
	private time = new Seg(
		"Time of day",
		TIME_NAMES.map((n, i) => [i, n]),
		(time) => this.changeRules({ time }),
	);
	private ruleChips: [RuleToggle, HTMLButtonElement][] = RULE_INFO.map(
		([key, label, note]) => {
			const b = h(
				"button",
				{
					class: "rule-chip",
					type: "button",
					"aria-pressed": "false",
					title: note,
				},
				label,
			);
			b.addEventListener("click", () =>
				this.changeRules({ [key]: b.getAttribute("aria-pressed") !== "true" }),
			);
			return [key, b];
		},
	);
	private ruleCtl = h(
		"div",
		"rules-ctl",
		this.speedClass.el,
		this.time.el,
		h("div", "rules-toggles", ...this.ruleChips.map(([, b]) => b)),
	);
	private rulesVal = h("span", "lobby-val");

	private view: LobbyView | null = null;
	private sig = "";
	private draft: RoomSettings | null = null;
	private draftAt = 0;

	constructor() {
		super("lobby modal", "lobby");
		this.botsRow = this.row(
			"Bots",
			"Fill the empty seats",
			this.bots.el,
			this.botsVal,
		);
		this.el.append(
			h(
				"div",
				"panel panel-wide glass lobby-panel",
				h(
					"div",
					"room-head",
					h("span", "room-label", "Room"),
					this.code,
					this.copyBtn,
					this.leave,
				),
				h("div", "room-sub", this.kind, " · ", this.count),
				h(
					"div",
					"lobby-body",
					h("div", "section", "Drivers"),
					this.drivers,
					this.watchHead,
					this.watchers,
					h("div", "section lobby-race-head", "Next race", this.setBy),
					h(
						"div",
						"row",
						h("div", "row-l", h("div", "row-label", "Track"), this.trackNote),
						h("div", "row-c", this.trackCtl),
					),
					this.codeRow,
					this.row("Laps", "", this.laps.el, this.lapsVal),
					this.row(
						"Items",
						"Gusts, eddies and tailwinds",
						this.items,
						this.itemsVal,
					),
					this.botsRow,
					this.row(
						"Rules",
						"Speed class, time of day, extra mechanics",
						this.ruleCtl,
						this.rulesVal,
					),
				),
				this.status,
				h(
					"div",
					{ class: "panel-foot", "data-row": "" },
					this.replay,
					this.watch,
					this.start,
					this.ready,
				),
			),
		);
		this.copyBtn.addEventListener("click", () => {
			const b = this.copyBtn;
			void navigator.clipboard
				?.writeText(inviteUrl(this.view?.code ?? ""))
				.then(
					() => this.flash(b, "Copied"),
					() => this.flash(b, "Copy failed"),
				);
		});
		this.newTrack.addEventListener("click", () =>
			this.change({ seed: rollSeed(Math.random(), Math.random()), code: null }),
		);
		this.daily.addEventListener("click", () =>
			this.change({ seed: dailySeed(), code: null }),
		);
		this.codeRow.hidden = true;
		this.paste.addEventListener("click", () => {
			this.codeRow.hidden = !this.codeRow.hidden;
			this.codeNote.textContent = "";
			if (!this.codeRow.hidden) this.codeIn.focus();
		});
		const use = () => {
			const bytes = parseCode(this.codeIn.value);
			if (!bytes || !validCode(bytes)) {
				this.codeNote.textContent =
					"That isn't a track code that can be raced.";
				return;
			}
			this.codeIn.value = "";
			this.codeNote.textContent = "";
			this.codeRow.hidden = true;
			this.change({ seed: customSeed(bytes), code: bytes });
		};
		this.codeUse.addEventListener("click", use);
		this.codeIn.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				use();
			}
		});
		this.items.addEventListener("click", () =>
			this.change({ items: !this.settings()?.items }),
		);
		this.ready.addEventListener("click", () => {
			const v = this.view;
			const m = v && this.member(v);
			if (!v || !m) return;
			const solo =
				v.lobby.members.length === 1 && roomRules(v.lobby.kind).soloStart;
			if (solo) this.onStart();
			else this.onReady(!m.ready, false);
		});
		this.watch.addEventListener("click", () => {
			const v = this.view;
			const m = v && this.member(v);
			if (m) this.onReady(false, !m.watch);
		});
		this.start.addEventListener("click", () => this.onStart());
	}

	/** Back / Esc: take back a Ready. */
	unready(): boolean {
		const v = this.view;
		const m = v && this.member(v);
		if (!m?.ready) return false;
		this.onReady(false, false);
		return true;
	}

	update(v: LobbyView): void {
		this.view = v;
		const l = v.lobby;
		// Show the host's own edits until the room confirms (or ignores) them.
		const d = this.draft;
		if (
			d &&
			((d.seed === l.settings.seed &&
				d.laps === l.settings.laps &&
				d.items === l.settings.items &&
				d.bots === l.settings.bots &&
				sameRules(cleanRules(d.rules), cleanRules(l.settings.rules))) ||
				performance.now() - this.draftAt > DRAFT_MS)
		)
			this.draft = null;
		const s = this.draft ?? l.settings;
		const me = this.member(v);
		const rules = roomRules(l.kind);
		const host = l.members.find((m) => m.id === l.hostId);
		const amHost = rules.hostControls && l.hostId === v.me;
		const alone = l.members.length === 1;
		// Alone, Ready starts at once. Ranked: everyone else left the match,
		// and Ready runs the usual countdown, then the race (they score as Left).
		const solo = alone && rules.soloStart;
		const ranked = l.kind === "ranked";
		const lobby = l.phase === "lobby";
		const secs = v.countdown >= 0 ? Math.ceil(v.countdown) : -1;

		// Buttons (cheap to set every time).
		// Ranked: sitting a match out would only score you as Left.
		this.watch.hidden = alone || !me || ranked;
		setLabel(this.watch, me?.watch ? "Drive" : "Watch");
		this.ready.hidden = !me || me.watch;
		this.ready.disabled = !lobby;
		this.ready.setAttribute("aria-pressed", String(!!me?.ready));
		setLabel(
			this.ready,
			solo
				? "Start race"
				: me?.ready
					? secs >= 0
						? `Cancel · ${secs}`
						: "Ready ✓"
					: "Ready",
		);
		this.start.hidden = !amHost || alone;
		this.start.disabled = !lobby;
		this.replay.hidden = !v.canReplay;

		const sig = JSON.stringify([
			v.code,
			v.me,
			v.trackName,
			l.kind,
			l.phase,
			l.hostId,
			s,
			secs,
			l.members,
		]);
		if (sig === this.sig) return;
		this.sig = sig;

		this.code.textContent = v.code;
		this.kind.textContent = KIND_LABEL[l.kind];
		const racers = l.members.filter((m) => !m.watch);
		const bots = rules.bots
			? Math.min(s.bots, MAX_BOTS + 1 - racers.length)
			: 0;
		const n = l.members.length;
		this.count.textContent = `${n} ${n === 1 ? "player" : "players"} · ${bots} ${bots === 1 ? "bot" : "bots"}`;

		// Drivers in seat order (the next grid), then those watching.
		this.drivers.replaceChildren(
			...racers.map((m, i) => this.memberRow(m, v, l, i)),
		);
		const watching = l.members.filter((m) => m.watch);
		this.watchHead.hidden = watching.length === 0;
		this.watchers.replaceChildren(
			...watching.map((m) => this.memberRow(m, v, l, -1)),
		);

		// Settings: controls for the host, plain values for everyone else.
		const daily = s.seed === dailySeed();
		const name = s.seed === l.settings.seed ? v.trackName : "…";
		this.trackNote.textContent = s.code
			? `${name} · custom`
			: `${name} · #${seedLabel(s.seed)}${daily ? " · today's" : ""}`;
		this.setBy.textContent = amHost
			? ""
			: rules.hostControls
				? host
					? `Set by ${host.name}`
					: ""
				: "Set by the room";
		this.trackCtl.hidden = !amHost;
		// Track codes are for private rooms (ranked stays on seeds).
		this.paste.hidden = l.kind !== "private";
		if (!amHost || l.kind !== "private") this.codeRow.hidden = true;
		this.daily.hidden = daily;
		this.laps.set(s.laps);
		this.items.setAttribute("aria-checked", String(s.items));
		this.bots.set(s.bots);
		this.laps.el.hidden = !amHost;
		this.items.hidden = !amHost;
		this.bots.el.hidden = !amHost;
		this.lapsVal.hidden = amHost;
		this.itemsVal.hidden = amHost;
		this.botsVal.hidden = amHost;
		this.lapsVal.textContent = `${s.laps} ${s.laps === 1 ? "lap" : "laps"}`;
		this.itemsVal.textContent = s.items ? "On" : "Off";
		this.botsVal.textContent = botsLabel(s.bots);
		this.botsRow.hidden = !rules.bots;
		const rr = cleanRules(s.rules);
		this.speedClass.set(rr.speedClass);
		this.time.set(rr.time);
		for (const [key, b] of this.ruleChips) {
			b.setAttribute("aria-pressed", String(rr[key]));
			b.disabled = !amHost || !lobby;
		}
		this.ruleCtl.hidden = !amHost;
		this.rulesVal.hidden = amHost;
		this.rulesVal.textContent = rulesSummary(rr) || "Standard";
		for (const b of [
			this.newTrack,
			this.daily,
			this.paste,
			this.codeUse,
			this.items,
		])
			b.disabled = !amHost || !lobby;

		// What happens next.
		const waiting = racers
			.filter((m) => !m.ready)
			.map((m) => (m.id === v.me ? "you" : m.name));
		this.status.className = `lobby-status${secs >= 0 ? " go" : ""}`;
		this.status.textContent = !lobby
			? "A race is on. Everyone meets back here after it."
			: secs >= 0
				? `Starting in ${secs}…`
				: solo
					? "Just you so far. Share the link, or start on your own."
					: alone
						? // Only a match does this (no solo start): the others left.
							"The other drivers left. Press Ready to race the match anyway."
						: racers.length === 0
							? "Everyone's watching. Someone has to drive."
							: waiting.length
								? `Waiting for ${listNames(waiting)}`
								: "";
	}

	private member(v: LobbyView): LobbyMember | undefined {
		return v.lobby.members.find((m) => m.id === v.me);
	}

	/** Settings as shown: the host's unconfirmed edits, else the room's. */
	private settings(): RoomSettings | undefined {
		return this.draft ?? this.view?.lobby.settings;
	}

	/**
	 * Host edit. Several can go out before the room answers (or before the
	 * next frame), so each builds on the last one sent, not the last received.
	 */
	private change(patch: Partial<RoomSettings>): void {
		const v = this.view;
		const base = this.settings();
		if (!v || !base) return;
		this.draft = { ...base, ...patch };
		this.draftAt = performance.now();
		this.onSettings(this.draft);
		this.update(v);
	}

	/** Host edit of the race rules. */
	private changeRules(patch: Partial<RaceRules>): void {
		const base = cleanRules(this.settings()?.rules);
		this.change({ rules: { ...base, ...patch } });
	}

	private row(
		label: string,
		note: string,
		control: HTMLElement,
		value: HTMLElement,
	): HTMLElement {
		return h(
			"div",
			"row",
			h(
				"div",
				"row-l",
				h("div", "row-label", label),
				...(note ? [h("div", "row-note", note)] : []),
			),
			h("div", "row-c", control, value),
		);
	}

	/** `seat`: index in the next grid (its colour), -1 = watching. */
	private memberRow(
		m: LobbyMember,
		v: LobbyView,
		l: LobbyState,
		seat: number,
	): HTMLElement {
		const tags: HTMLElement[] = [];
		if (m.id === l.hostId && roomRules(l.kind).hostControls)
			tags.push(h("em", "lobby-tag host", "Host"));
		if (m.id === v.me) tags.push(h("em", "lobby-tag", "You"));
		const state =
			l.phase === "race"
				? m.kart >= 0
					? ["race", "Racing"]
					: ["watch", "Watching"]
				: m.watch
					? ["watch", "Watching"]
					: m.ready
						? ["ready", "Ready"]
						: ["wait", "Not ready"];
		return h(
			"div",
			`lobby-member${m.id === v.me ? " me" : ""}`,
			h("i", {
				class: "dot",
				// The member's own kart paint (primary / accent), else the seat's.
				style: m.looks
					? `background:linear-gradient(135deg,${paintCss(m.looks.paint)} 0 58%,${paintCss(m.looks.accent)} 58%)`
					: seat >= 0
						? `background:${kartColor(seat)}`
						: "",
			}),
			h("span", "lobby-name", m.name),
			...tags,
			h("span", "lobby-ping", m.ping > 0 ? `${m.ping} ms` : ""),
			h("span", `lobby-state ${state[0]}`, state[1] ?? ""),
		);
	}

	private flash(b: HTMLButtonElement, text: string): void {
		b.textContent = text;
		setTimeout(() => {
			b.textContent = "Copy link";
		}, 1400);
	}
}
