/** Title, pause, settings, results and error screens. */
import {
	type RuleToggle,
	SPEED_CLASS_NAMES,
	seedLabel,
	TIME_NAMES,
} from "../../sim/index.ts";
import { SOLO } from "../edition.ts";
import type { Action } from "../input/bindings.ts";
import { actionGlyph, menuGlyph, steerGlyphs } from "../input/glyphs.ts";
import type { Device } from "../input/index.ts";
import {
	boundSwitch,
	button,
	chip,
	copyFlash,
	flashText,
	formatGap,
	formatTime,
	h,
	ordinal,
	Seg,
	settingRow,
	Text,
} from "./dom.ts";
import { kartColor } from "./minimap.ts";
import { defaultFocus, usable } from "./nav.ts";
import { RULE_INFO, SPEED_CLASS_NOTE, TIME_NOTE } from "./rulehud.ts";
import { cleanName, type Settings } from "./settings.ts";

export class Screen {
	readonly el: HTMLElement;
	constructor(
		cls: string,
		readonly name: string,
	) {
		this.el = h("section", { class: `screen ${cls}`, "aria-hidden": "true" });
		this.el.inert = true;
	}
	get visible(): boolean {
		return this.el.classList.contains("on");
	}
	show(focus = true): void {
		this.el.classList.add("on");
		this.el.inert = false;
		this.el.setAttribute("aria-hidden", "false");
		if (focus) this.focusPrimary();
	}
	hide(): void {
		this.el.classList.remove("on");
		this.el.inert = true;
		this.el.setAttribute("aria-hidden", "true");
		const a = document.activeElement;
		if (a instanceof HTMLElement && this.el.contains(a)) a.blur();
	}
	/** The primary control if it is showing and enabled, else the first one. */
	focusPrimary(): void {
		defaultFocus(this.el)?.focus({ preventScroll: true });
	}

	/** Focus `el`, or the default control if it is hidden or disabled. */
	focusOn(el: HTMLElement): void {
		if (usable(el)) el.focus({ preventScroll: true });
		else this.focusPrimary();
	}
}

/** Swap a chip's label for a moment ("Copied"). */
export function flashChip(b: HTMLButtonElement, text: string): void {
	const was = b.dataset.label ?? b.textContent ?? "";
	b.dataset.label = was;
	b.textContent = text;
	setTimeout(() => {
		b.textContent = was;
	}, 1400);
}

export class TitleScreen extends Screen {
	readonly race = button("Race", "btn btn-primary", true);
	readonly online = button("Online", "btn btn-ghost");
	readonly garage = button("Garage", "btn btn-ghost");
	readonly newTrack = button("New track", "btn btn-ghost");
	/** Open the track editor on a blank page. */
	readonly create = button("Create", "btn btn-ghost");
	readonly settings = button("Settings", "btn btn-ghost");
	/** Open the track editor on this track. */
	readonly remix = chip("Remix");
	readonly share = chip("Copy link");
	/** Jump to today's shared track (hidden while it's already showing). */
	readonly daily = chip("Today's track");
	/** Daily Time Attack on today's track (src/client/timeattack/). */
	readonly timeAttack = chip("Daily time attack", "chip-btn chip-ta");
	private trackName = h("div", "track-name", "…");
	private seed = h("span", "track-seed", "");
	private hint = h("div", "hint");
	private notice = h("div", { class: "title-notice glass", role: "status" });

	constructor() {
		super("title", "title");
		const word = h("h1", { class: "wordmark", "aria-label": "slipstream" });
		for (const [i, ch] of [..."slipstream"].entries())
			word.append(h("span", { style: `--i:${i}` }, ch));
		this.el.append(
			h("div", "title-scrim"),
			h(
				"div",
				"title-main",
				word,
				h(
					"div",
					"track-card glass",
					h("div", "track-label", h("span", "", "Track"), this.seed),
					this.trackName,
					h(
						"div",
						"track-actions",
						this.share,
						this.remix,
						this.daily,
						this.timeAttack,
					),
				),
				h(
					"div",
					{ class: "title-actions", "data-row": "" },
					this.race,
					this.online,
					this.garage,
					this.newTrack,
					this.create,
					this.settings,
				),
				this.notice,
			),
			this.hint,
		);
		if (SOLO) {
			// Single-player site: online stays in view, dimmed, as coming soon.
			this.online.classList.add("btn-soon");
			this.online.append(h("span", "btn-tag", "Soon"));
		}
		this.share.addEventListener("click", () =>
			copyFlash(this.share, location.href, "Copy link"),
		);
		this.setDevice("keyboard");
	}

	/**
	 * `daily` is the day's label ("5 Dec") when this is today's track;
	 * `custom`: a hand-made track (a track code).
	 */
	setTrack(
		name: string,
		seed: number,
		daily: string | null = null,
		custom = false,
	): void {
		this.trackName.textContent = name;
		this.seed.textContent = custom
			? "Custom"
			: daily
				? `Daily · ${daily}`
				: `#${seedLabel(seed)}`;
		this.daily.hidden = daily !== null;
		this.trackName.animate(
			[
				{ opacity: 0, transform: "translateY(6px)" },
				{ opacity: 1, transform: "none" },
			],
			{ duration: 380, easing: "cubic-bezier(.2,.8,.2,1)" },
		);
	}

	/** A quiet one-line note under the buttons (e.g. why the game is slow). */
	showNotice(text: string, action?: { label: string; run: () => void }): void {
		this.notice.textContent = text;
		if (action) {
			const b = chip(action.label, "chip-btn notice-btn");
			b.addEventListener("click", () => {
				action.run();
				b.remove();
			});
			this.notice.append(" ", b);
		}
		this.notice.classList.add("on");
	}

	setReady(ready: boolean): void {
		this.race.disabled = !ready;
		this.online.disabled = !ready;
		this.garage.disabled = !ready;

		this.newTrack.disabled = !ready;
		this.create.disabled = !ready;
		this.remix.disabled = !ready;
		this.el.classList.toggle("loading", !ready);
	}

	setDevice(d: Device): void {
		this.hint.classList.toggle("hint-touch", d === "touch");
		const g = (a: Action) => actionGlyph(a, d);
		this.hint.replaceChildren(
			...hintRow(
				...(d === "touch"
					? ["Drag to steer", "Hold Drift, release to boost"]
					: d === "gamepad"
						? [
								hint("race", menuGlyph("confirm", d)),
								hint("go", g("accel")),
								hint("brake", g("brake")),
								hint("drift", g("drift")),
								hint("item", g("item")),
								hint("reset", g("reset")),
							]
						: [
								hint("race", menuGlyph("confirm", d)),
								hint("steer", ...steerGlyphs()),
								hint("go / brake", g("accel"), g("brake")),
								hint("drift", g("drift")),
								hint("item", g("item")),
								hint("reset", g("reset")),
								hint("pause", menuGlyph("pause", d)),
							]),
			),
		);
	}
}

/** One key hint: its glyphs, then what it does. */
export const hint = (label: string, ...glyphs: HTMLElement[]): HTMLElement =>
	h("span", "", ...glyphs, ` ${label}`);

/** Hints in a line, "·" between them. */
export function hintRow(...items: (Node | string)[]): (Node | string)[] {
	return items.flatMap((el, i) => (i ? [h("i", "sep", "·"), el] : [el]));
}

/** "(A) select · (B) back" under a menu, in the active device's glyphs. */
export function setMenuHint(el: HTMLElement, d: Device, back: string): void {
	el.replaceChildren(
		...(d === "touch"
			? []
			: hintRow(
					hint("select", menuGlyph("confirm", d)),
					hint(back, menuGlyph(d === "gamepad" ? "back" : "pause", d)),
				)),
	);
}

export class PauseScreen extends Screen {
	readonly resume = button("Resume", "btn btn-primary", true);
	readonly restart = button("Restart race");
	readonly settings = button("Settings");
	readonly quit = button("Quit to title");
	/** Open the track editor on this track (hidden in rooms). */
	readonly remix = chip("Remix track");
	readonly copyCode = chip("Copy track code");
	readonly hint = h("div", "menu-hint");
	constructor() {
		super("pause modal", "pause");
		this.el.append(
			h(
				"div",
				"panel glass",
				h("h2", "panel-title", "Paused"),
				h("div", "stack", this.resume, this.restart, this.settings, this.quit),
				h(
					"div",
					{ class: "menu-chips", "data-row": "" },
					this.remix,
					this.copyCode,
				),
				this.hint,
			),
		);
	}
}

export class SettingsScreen extends Screen {
	readonly done = button("Done", "btn btn-primary", true);
	readonly hint = h("div", "menu-hint");
	/** Rebinding rows (ui/controls.ts) mount here, in the Controls section. */
	readonly controlsSlot = h("div", "controls-slot");
	onChange: (s: Settings, key: keyof Settings) => void = () => {};
	/** Under Graphics: what Auto is running at right now. */
	private graphicsNote: HTMLElement;

	constructor(private s: Settings) {
		super("settings modal", "settings");
		const rows = h("div", "rows");
		const section = (t: string) => rows.append(h("div", "section", t));

		section("Display");
		const graphics = settingRow(
			"Graphics",
			this.segmented("graphics", [
				["auto", "Auto"],
				["low", "Low"],
				["medium", "Med"],
				["high", "High"],
			]),
			" ",
		);
		this.graphicsNote = graphics.querySelector(".row-note") as HTMLElement;
		rows.append(
			graphics,
			settingRow(
				"Calm mode",
				this.toggle("calm"),
				"No flashing or camera shake",
			),
			settingRow("Show FPS", this.toggle("showFps")),
		);
		section("Driving");
		rows.append(
			settingRow(
				"Auto-accelerate",
				this.toggle("autoAccel"),
				"Keyboard and gamepad. Touch always accelerates.",
			),
			settingRow(
				"Items",
				this.toggle("items"),
				"Pick-ups on the track. Off for pure racing. From the next race.",
			),
			settingRow(
				"Ghost",
				this.toggle("ghost"),
				"Race your best lap on this track",
			),
		);
		section("Race rules");
		rows.append(
			settingRow(
				"Speed class",
				this.seg(
					SPEED_CLASS_NAMES.map((n, i) => [i, n]),
					() => this.s.rules.speedClass,
					(v) => {
						this.s.rules.speedClass = v;
					},
					"rules",
				),
				SPEED_CLASS_NOTE,
			),
			settingRow(
				"Time of day",
				this.seg(
					TIME_NAMES.map((n, i) => [i, n]),
					() => this.s.rules.time,
					(v) => {
						this.s.rules.time = v;
					},
					"rules",
				),
				TIME_NOTE,
			),
			...RULE_INFO.map(([key, label, note]) =>
				settingRow(label, this.ruleToggle(key), note),
			),
			h("div", "row-note rules-foot", "Solo races. From the next race."),
		);
		section("Touch");
		rows.append(
			settingRow(
				"Steering",
				this.segmented("touchSteer", [
					["follow", "Follow"],
					["halves", "Halves"],
				]),
				"Follow: drag anywhere. Halves: hold a side of the screen.",
			),
			settingRow(
				"Button size",
				this.segmented("touchSize", [
					["s", "S"],
					["m", "M"],
					["l", "L"],
				]),
			),
			settingRow(
				"Button opacity",
				this.segmented("touchOpacity", [
					[0.45, "Faint"],
					[0.8, "Clear"],
					[1, "Solid"],
				]),
			),
			settingRow(
				"Left-handed",
				this.toggle("touchLeft"),
				"Buttons on the left, steer on the right",
			),
		);
		section("Controls");
		rows.append(this.controlsSlot);
		section("Sound");
		rows.append(
			settingRow("Volume", this.slider("volume", "Volume")),
			settingRow("Music", this.slider("musicVolume", "Music volume")),
			settingRow("Mute", this.toggle("muted")),
		);
		section("Profile");
		rows.append(
			settingRow("Driver name", this.nameInput()),
			settingRow(
				"First-race tips",
				this.resetTips(),
				"Show the driving tips again",
			),
		);

		this.el.append(
			h(
				"div",
				"panel panel-wide glass",
				h("h2", "panel-title", "Settings"),
				rows,
				h("div", "panel-foot", this.hint, this.done),
			),
		);
	}

	override focusPrimary(): void {
		const first = this.el.querySelector<HTMLElement>(
			".rows button, .rows input",
		);
		const group = first?.closest('[role="radiogroup"]');
		const target =
			group?.querySelector<HTMLElement>('[aria-checked="true"]') ?? first;
		target?.focus({ preventScroll: true });
	}

	setGraphicsNote(text: string): void {
		this.graphicsNote.textContent = text;
	}

	private emit(key: keyof Settings) {
		this.onChange(this.s, key);
	}

	private toggle(
		key:
			| "calm"
			| "showFps"
			| "autoAccel"
			| "muted"
			| "items"
			| "ghost"
			| "touchLeft",
	): HTMLElement {
		return boundSwitch(
			() => this.s[key],
			(on) => {
				this.s[key] = on;
			},
			() => this.emit(key),
		).el;
	}

	/** A switch for one race-rule toggle (settings.rules). */
	private ruleToggle(key: RuleToggle): HTMLElement {
		const t = boundSwitch(
			() => this.s.rules[key],
			(on) => {
				this.s.rules[key] = on;
			},
			() => this.emit("rules"),
		);
		this.syncs.push(t.sync);
		return t.el;
	}

	/** A choice group: `get`/`set` read and write the value, `key` is emitted. */
	private seg<T>(
		options: [T, string][],
		get: () => T,
		set: (v: T) => void,
		key: keyof Settings,
	): HTMLElement {
		const seg: Seg<T> = new Seg(undefined, options, (v) => {
			set(v);
			seg.set(v);
			this.emit(key);
		});
		const sync = () => seg.set(get());
		sync();
		this.syncs.push(sync);
		return seg.el;
	}

	private segmented<
		K extends "graphics" | "touchSteer" | "touchSize" | "touchOpacity",
	>(key: K, options: [Settings[K], string][]): HTMLElement {
		return this.seg(
			options,
			() => this.s[key],
			(v) => {
				this.s[key] = v;
			},
			key,
		);
	}

	/** Radio groups re-read the settings (changed outside this screen). */
	refresh(): void {
		for (const sync of this.syncs) sync();
	}

	private syncs: (() => void)[] = [];

	private slider(key: "volume" | "musicVolume", label: string): HTMLElement {
		const out = h("span", "slider-v", `${Math.round(this.s[key] * 100)}`);
		const input = h("input", {
			type: "range",
			min: 0,
			max: 100,
			step: 1,
			value: Math.round(this.s[key] * 100),
			"aria-label": label,
		});
		const sync = () => {
			input.style.setProperty("--v", `${input.value}%`);
			out.textContent = input.value;
		};
		sync();
		input.addEventListener("input", () => {
			this.s[key] = Number(input.value) / 100;
			sync();
			this.emit(key);
		});
		return h("div", "slider", input, out);
	}

	private resetTips(): HTMLElement {
		const b = chip("Reset tips");
		b.setAttribute("aria-label", "Reset tips");
		const sync = () => {
			b.disabled = this.s.tips.length === 0;
		};
		b.addEventListener("click", () => {
			this.s.tips = [];
			this.emit("tips");
			flashText(b, "Tips reset", "Reset tips");
			sync();
		});
		// Re-check whenever the screen opens (tips are learned mid-race).
		this.syncTips = sync;
		sync();
		return b;
	}

	private syncTips: () => void = () => {};

	override show(focus = true): void {
		this.syncTips();
		// The name can also change in the Online panel.
		const name = this.el.querySelector<HTMLInputElement>(".text");
		if (name) name.value = this.s.name;
		super.show(focus);
	}

	private nameInput(): HTMLElement {
		const input = h("input", {
			type: "text",
			class: "text",
			maxlength: 16,
			value: this.s.name,
			spellcheck: "false",
			autocomplete: "off",
			"aria-label": "Driver name",
		});
		const commit = () => {
			this.s.name = cleanName(input.value);
			input.value = this.s.name;
			this.emit("name");
		};
		input.addEventListener("change", commit);
		input.addEventListener("blur", commit);
		return input;
	}
}

export interface ResultRow {
	id: number;
	place: number;
	name: string;
	/** Total seconds, or -1 if still racing. */
	time: number;
	best: number;
	player: boolean;
}

interface ResultRowEl {
	el: HTMLElement;
	pos: Text;
	name: Text;
	time: Text;
	best: Text;
}

function resultRow(id: number): ResultRowEl {
	const pos = h("span", "res-pos");
	const name = h("span");
	const time = h("span", "num");
	const best = h("span", "num dim");
	const el = h(
		"div",
		"res-row",
		pos,
		h(
			"span",
			"res-name",
			h("i", { class: "dot", style: `background:${kartColor(id)}` }),
			name,
		),
		time,
		best,
	);
	return {
		el,
		pos: new Text(pos),
		name: new Text(name),
		time: new Text(time),
		best: new Text(best),
	};
}

export class ResultsScreen extends Screen {
	readonly again = button("Race again", "btn btn-primary", true);
	readonly replay = button("Watch replay");
	readonly newTrack = button("New track");
	readonly title = button("Title");
	/** Open the track editor on this track (hidden in rooms). */
	readonly remix = chip("Remix track");
	readonly copyCode = chip("Copy track code");
	private heading = h("div", "res-place");
	private sub = h("div", "res-sub");
	private note = h("div", "res-note");
	private table = h("div", "res-table");
	private sig = "";
	private rows = new Map<number, ResultRowEl>();

	constructor() {
		super("results modal", "results");
		this.el.append(
			h(
				"div",
				"panel panel-wide glass",
				h("div", "res-head", this.heading, this.sub, this.note),
				h(
					"div",
					"res-cols",
					h("span", "", "Pos"),
					h("span", "", "Driver"),
					h("span", "num", "Time"),
					h("span", "num", "Best lap"),
				),
				this.table,
				h(
					"div",
					{ class: "menu-chips", "data-row": "" },
					this.remix,
					this.copyCode,
				),
				h(
					"div",
					{ class: "panel-foot", "data-row": "" },
					this.replay,
					this.again,
					this.newTrack,
					this.title,
				),
			),
		);
	}

	/** `final`: the race is over, so karts without a time did not finish. */
	setRows(rows: ResultRow[], trackName: string, final = false): void {
		const sig = `${final}|${rows
			.map((r) => `${r.id}:${r.place}:${r.time}:${r.best}:${r.name}`)
			.join("|")}`;
		if (sig === this.sig) return;
		this.sig = sig;
		const me = rows.find((r) => r.player);
		if (me) {
			this.heading.replaceChildren(
				h("span", "res-n", String(me.place)),
				h("span", "res-suf", ordinal(me.place)),
			);
			this.heading.dataset.place = String(me.place);
			this.sub.textContent = `${trackName} · ${me.time >= 0 ? formatTime(me.time) : "—"}`;
		} else {
			// Spectating (online, joined mid-race): no place of our own.
			this.heading.replaceChildren(h("span", "res-suf", "Results"));
			delete this.heading.dataset.place;
			this.sub.textContent = trackName;
		}
		const lead = rows.find((r) => r.time >= 0)?.time ?? 0;
		// One element per driver, kept across updates: as others finish, rows
		// change text and slide to their new place instead of re-entering.
		const before = new Map<number, number>();
		for (const [id, row] of this.rows) before.set(id, row.el.offsetTop);
		const fresh = this.rows.size === 0;
		const order: HTMLElement[] = [];
		rows.forEach((r, i) => {
			let row = this.rows.get(r.id);
			if (!row) {
				row = resultRow(r.id);
				if (fresh) row.el.style.setProperty("--d", `${i * 28}ms`);
				else row.el.style.animation = "none";
				this.rows.set(r.id, row);
			}
			row.el.classList.toggle("me", r.player);
			row.pos.set(String(r.place));
			row.name.set(r.name);
			row.time.set(
				r.time < 0
					? final
						? "—"
						: "racing…"
					: i === 0 || r.time === lead
						? formatTime(r.time)
						: formatGap(r.time - lead),
			);
			row.best.set(r.best > 0 ? formatTime(r.best) : "—");
			order.push(row.el);
		});
		const keep = new Set(rows.map((r) => r.id));
		for (const id of [...this.rows.keys()])
			if (!keep.has(id)) this.rows.delete(id);
		// replaceChildren with the same nodes only moves them (no re-entry).
		this.table.replaceChildren(...order);
		if (fresh || document.documentElement.classList.contains("calm")) return;
		for (const [id, row] of this.rows) {
			const was = before.get(id);
			if (was === undefined) continue;
			const dy = was - row.el.offsetTop;
			if (dy === 0) continue;
			row.el.animate(
				[{ transform: `translateY(${dy}px)` }, { transform: "none" }],
				{ duration: 420, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
			);
		}
	}

	/** Best-lap ghost line (empty hides it); `fresh`: beaten this race. */
	setNote(text: string, fresh = false): void {
		this.note.textContent = text;
		this.note.classList.toggle("on", text !== "");
		this.note.classList.toggle("fresh", fresh);
	}

	resetRows(): void {
		this.sig = "";
		this.rows.clear();
		this.table.replaceChildren();
	}
}

export function errorScreen(title: string, body: string): HTMLElement {
	return h(
		"section",
		"screen error on",
		h(
			"div",
			"panel glass",
			h("h2", "panel-title", title),
			h("p", "panel-body", body),
		),
	);
}
