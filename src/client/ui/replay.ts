/**
 * Replay screen: a minimal broadcast HUD (REPLAY tag, position tower, the
 * focused kart's name) and the transport bar (play/pause, skip 10 s,
 * scrubber, 1x/2x/4x, Director / Follow me, exit). Styles in replay.css.
 *
 * Keyboard shortcuts are handled here; gamepad and Esc arrive through the
 * shell's menu actions (main.ts).
 */
import type { KartState, World } from "../../sim/index.ts";
import { GP } from "../input/bindings.ts";
import { keyGlyph, menuGlyph, padGlyph } from "../input/glyphs.ts";
import type { Device } from "../input/index.ts";
import { Flag, h, ordinal, Text } from "./dom.ts";
import { kartColor } from "./minimap.ts";
import { Screen } from "./screens.ts";

const SVG = "http://www.w3.org/2000/svg";
const SKIP = 10;

function icon(d: string, stroke = false): SVGSVGElement {
	const svg = document.createElementNS(SVG, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("aria-hidden", "true");
	const p = document.createElementNS(SVG, "path");
	p.setAttribute("d", d);
	if (stroke) svg.classList.add("stroke");
	svg.append(p);
	return svg;
}
const PLAY = "M8 5.5v13l10.5-6.5z";
const PAUSE = "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z";
const CLOSE = "M6.5 6.5l11 11M17.5 6.5l-11 11";

/** m:ss */
function clock(seconds: number): string {
	const s = Math.max(0, Math.floor(seconds));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export interface ReplayUiState {
	status: "loading" | "ready" | "missing";
	time: number;
	duration: number;
	complete: boolean;
	buffering: boolean;
	playing: boolean;
	speed: number;
	followMe: boolean;
	/** The player raced (Follow me is possible). */
	canFollow: boolean;
	world: World | null;
	/** Display names by kart index. */
	names: readonly string[];
	focus: number;
	rival: number;
	local: number;
}

export class ReplayScreen extends Screen {
	readonly play = h(
		"button",
		{
			class: "rp-btn rp-play",
			type: "button",
			"data-primary": true,
			"aria-label": "Play",
		},
		icon(PLAY),
	);
	readonly back = h(
		"button",
		{ class: "rp-btn rp-skip", type: "button", "aria-label": "Back 10 s" },
		"−10",
	);
	readonly fwd = h(
		"button",
		{ class: "rp-btn rp-skip", type: "button", "aria-label": "Forward 10 s" },
		"+10",
	);
	readonly exit = h(
		"button",
		{ class: "rp-btn rp-exit", type: "button", "aria-label": "Exit replay" },
		icon(CLOSE, true),
	);
	readonly scrub = h("input", {
		type: "range",
		class: "rp-scrub",
		min: 0,
		max: 1,
		step: 0.1,
		value: 0,
		"aria-label": "Replay position",
	});
	readonly hint = h("div", "menu-hint rp-hint");

	onPlay: () => void = () => {};
	onSkip: (seconds: number) => void = () => {};
	onSeek: (seconds: number) => void = () => {};
	onSpeed: (speed: 1 | 2 | 4) => void = () => {};
	onFollow: (on: boolean) => void = () => {};
	onExit: () => void = () => {};

	private speedBtns: HTMLButtonElement[] = [];
	private modeBtns: HTMLButtonElement[] = [];
	private timeText: Text;
	private durText: Text;
	private status = h("div", { class: "rp-status glass", role: "status" });
	private statusText = new Text(this.status);
	private statusOn = new Flag(this.status, "on");
	private tower = h("div", "rp-tower glass");
	private towerSig = "";
	private lapText: Text;
	private rows = h("ol", "rp-rows");
	private focusEl = h("div", "rp-focus");
	private focusSig = "";
	private dragging = false;
	/** What the play button shows (it is built showing Play). */
	private playing = false;
	private duration = 0;

	constructor() {
		super("replay", "replay");
		const time = h("span", "rp-time", "0:00");
		const dur = h("span", "rp-time rp-dur", "0:00");
		this.timeText = new Text(time);
		this.durText = new Text(dur);
		const lap = h("span", "rp-lap", "");
		this.lapText = new Text(lap);
		this.tower.append(h("div", "rp-tower-head", lap), this.rows);

		const speed = this.seg("Speed", ["1×", "2×", "4×"], this.speedBtns, (i) =>
			this.onSpeed(([1, 2, 4] as const)[i] ?? 1),
		);
		const mode = this.seg(
			"Camera",
			["Director", "Follow me"],
			this.modeBtns,
			(i) => this.onFollow(i === 1),
		);

		this.el.append(
			h(
				"div",
				"rp-tl",
				h("div", "rp-tag", h("i", "rp-dot"), "Replay"),
				this.tower,
			),
			this.focusEl,
			this.status,
			h(
				"div",
				"rp-foot",
				h(
					"div",
					"rp-bar glass",
					h("div", "rp-transport", this.back, this.play, this.fwd),
					h("div", "rp-track", time, this.scrub, dur),
					h("div", "rp-opts", speed, mode, this.exit),
				),
				this.hint,
			),
		);

		this.play.addEventListener("click", () => this.onPlay());
		this.back.addEventListener("click", () => this.onSkip(-SKIP));
		this.fwd.addEventListener("click", () => this.onSkip(SKIP));
		this.exit.addEventListener("click", () => this.onExit());
		this.scrub.addEventListener("input", () => {
			this.paintScrub();
			this.onSeek(Number(this.scrub.value));
		});
		const release = () => {
			this.dragging = false;
		};
		this.scrub.addEventListener("pointerdown", () => {
			this.dragging = true;
		});
		this.scrub.addEventListener("pointerup", release);
		this.scrub.addEventListener("pointercancel", release);
		this.scrub.addEventListener("blur", release);

		// Shortcuts beat focus navigation while the replay is up (capture phase,
		// before the global controls see the key).
		window.addEventListener(
			"keydown",
			(e) => {
				if (!this.visible || e.metaKey || e.ctrlKey || e.altKey) return;
				if (this.shortcut(e.code, e.repeat)) {
					e.preventDefault();
					e.stopPropagation();
				}
			},
			{ capture: true },
		);
	}

	private shortcut(code: string, repeat: boolean): boolean {
		switch (code) {
			case "Space":
			case "KeyK":
				if (!repeat) this.onPlay();
				return true;
			case "ArrowLeft":
			case "KeyJ":
				this.onSkip(-SKIP);
				return true;
			case "ArrowRight":
			case "KeyL":
				this.onSkip(SKIP);
				return true;
			case "Digit1":
			case "Numpad1":
				this.onSpeed(1);
				return true;
			case "Digit2":
			case "Numpad2":
				this.onSpeed(2);
				return true;
			case "Digit4":
			case "Numpad4":
				this.onSpeed(4);
				return true;
			case "KeyF":
				if (!repeat) this.onFollow(this.modeBtns[1]?.ariaChecked !== "true");
				return true;
			case "Home":
				this.onSeek(0);
				return true;
			case "End":
				this.onSeek(this.duration);
				return true;
		}
		return false;
	}

	private seg(
		label: string,
		names: string[],
		into: HTMLButtonElement[],
		pick: (i: number) => void,
	): HTMLElement {
		const g = h("div", {
			class: "seg rp-seg",
			role: "radiogroup",
			"aria-label": label,
		});
		names.forEach((name, i) => {
			const b = h(
				"button",
				{ type: "button", role: "radio", "aria-checked": "false" },
				name,
			);
			b.addEventListener("click", () => pick(i));
			into.push(b);
			g.append(b);
		});
		return g;
	}

	private paintScrub(): void {
		const max = Number(this.scrub.max) || 1;
		const v = (Number(this.scrub.value) / max) * 100;
		this.scrub.style.setProperty("--v", `${v.toFixed(2)}%`);
	}

	setDevice(d: Device): void {
		const sep = () => h("i", "sep", "·");
		const item = (label: string, ...g: HTMLElement[]) =>
			h("span", "", ...g, ` ${label}`);
		const items =
			d === "touch"
				? []
				: d === "gamepad"
					? [
							item("play", padGlyph(GP.A)),
							item("10 s", padGlyph(GP.LB), padGlyph(GP.RB)),
							item("speed", padGlyph(GP.X)),
							item("follow me", padGlyph(GP.Y)),
							item("exit", menuGlyph("back", d)),
						]
					: [
							item("play", keyGlyph("Space")),
							item("10 s", keyGlyph("ArrowLeft"), keyGlyph("ArrowRight")),
							item(
								"speed",
								keyGlyph("Digit1"),
								keyGlyph("Digit2"),
								keyGlyph("Digit4"),
							),
							item("follow me", keyGlyph("KeyF")),
							item("exit", menuGlyph("pause", d)),
						];
		this.hint.replaceChildren(
			...items.flatMap((el, i) => (i ? [sep(), el] : [el])),
		);
	}

	/** Play/pause button: Pause while playing, Play while paused. */
	setPlaying(on: boolean): void {
		if (on === this.playing) return;
		this.playing = on;
		this.play.replaceChildren(icon(on ? PAUSE : PLAY));
		this.play.setAttribute("aria-label", on ? "Pause" : "Play");
	}

	update(s: ReplayUiState): void {
		this.statusText.set(
			s.status === "missing"
				? "This replay is no longer available"
				: s.status === "loading"
					? "Loading replay…"
					: s.buffering
						? "Catching up with the race…"
						: "",
		);
		this.statusOn.set(s.status !== "ready" || s.buffering);
		this.duration = s.duration;
		this.setPlaying(s.playing);
		this.timeText.set(clock(s.time));
		this.durText.set(`${clock(s.duration)}${s.complete ? "" : "…"}`);
		this.scrub.max = String(Math.max(0.1, s.duration));
		if (!this.dragging) this.scrub.value = String(s.time);
		this.paintScrub();
		this.speedBtns.forEach((b, i) => {
			b.setAttribute("aria-checked", String([1, 2, 4][i] === s.speed));
		});
		const mode = this.modeBtns[1];
		if (mode) mode.disabled = !s.canFollow;
		this.modeBtns.forEach((b, i) => {
			b.setAttribute("aria-checked", String((i === 1) === s.followMe));
		});
		const w = s.world;
		if (!w || w.karts.length === 0) return;
		this.updateTower(w, s);
		this.updateFocus(w, s);
	}

	private updateTower(w: World, s: ReplayUiState): void {
		const order = [...w.karts].sort((a, b) => a.place - b.place);
		const lead = order[0] as KartState;
		const lap =
			lead.finishTick >= 0
				? "Finish"
				: w.phase === "countdown"
					? "Grid"
					: `Lap ${Math.max(1, Math.min(w.laps, lead.lap + 1))}/${w.laps}`;
		this.lapText.set(lap);
		const sig = `${order.map((k) => k.id).join(",")}|${s.focus}|${s.rival}|${s.local}|${s.names.join(",")}`;
		if (sig === this.towerSig) return;
		this.towerSig = sig;
		this.rows.replaceChildren(
			...order.map((k) => {
				const cls = [
					"rp-row",
					k.id === s.local ? "me" : "",
					k.id === s.focus ? "focus" : k.id === s.rival ? "rival" : "",
				]
					.filter(Boolean)
					.join(" ");
				return h(
					"li",
					cls,
					h("span", "rp-pos", String(k.place)),
					h("i", { class: "rp-col", style: `background:${kartColor(k.id)}` }),
					h("span", "rp-name", s.names[k.id] ?? `Driver ${k.id + 1}`),
				);
			}),
		);
	}

	private updateFocus(w: World, s: ReplayUiState): void {
		const k = w.karts[s.focus];
		const r = s.rival >= 0 ? w.karts[s.rival] : undefined;
		const sig = `${s.focus}|${k?.place}|${s.rival}|${s.names[s.focus]}|${s.names[s.rival]}`;
		if (sig === this.focusSig) return;
		this.focusSig = sig;
		if (!k) {
			this.focusEl.replaceChildren();
			return;
		}
		const name = s.names[s.focus] ?? `Driver ${s.focus + 1}`;
		this.focusEl.replaceChildren(
			h(
				"div",
				"rp-focus-card glass",
				h("i", { class: "rp-col", style: `background:${kartColor(k.id)}` }),
				h(
					"span",
					"rp-focus-pos",
					String(k.place),
					h("small", "", ordinal(k.place)),
				),
				h("span", "rp-focus-name", name),
				...(s.focus === s.local ? [h("em", "rp-you", "You")] : []),
			),
			...(r
				? [
						h(
							"div",
							"rp-focus-vs",
							`${r.place < k.place ? "chasing" : "holding off"} ${s.names[s.rival] ?? ""}`,
						),
					]
				: []),
		);
	}
}
