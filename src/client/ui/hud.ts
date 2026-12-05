/**
 * In-race HUD. Built once; every per-frame write goes through cached
 * setters so the DOM is only touched when a visible value changes.
 */
import { Flag, formatTime, h, ordinal, Prop, Text } from "./dom.ts";
import { ItemSlot } from "./itemslot.ts";
import { Minimap } from "./minimap.ts";
import { RuleHud } from "./rulehud.ts";

export interface HudState {
	place: number;
	total: number;
	lap: number;
	laps: number;
	time: number;
	lapTime: number;
	best: number;
	kmh: number;
	drift: number;
	driftLevel: number;
	boosting: boolean;
	wrongWay: boolean;
}

const GAUGE_MAX_KMH = 160;
/** Pop label per drift tier (driftLevel 1..3). */
const DRIFT_TEXT = ["", "Drift!", "Super drift!", "Ultra drift!"];

/** Result of the launch at GO (see sim startTier). */
export type StartResult = "perfect" | "good" | "stall";
const START_TEXT: Record<StartResult, string> = {
	perfect: "Perfect start!",
	good: "Good start",
	stall: "Stalled!",
};

export class Hud {
	readonly el: HTMLDivElement;
	readonly minimap = new Minimap();
	readonly item = new ItemSlot();
	/** Race-rule badges and meters (sparks, slipstream, neon). */
	readonly rules = new RuleHud();
	calm = false;

	private placeN: Text;
	private placeSuf: Text;
	private placeOf: Text;
	private lapV: Text;
	private timer: Text;
	private lapT: Text;
	private bestT: Text;
	private bestRow: Flag;
	private kmh: Text;
	private arc: Prop;
	private speedo: HTMLElement;
	private boost: Flag;
	private pips: HTMLElement;
	private pipLevel = -1;
	private pipOn: Flag;
	private wrong: Flag;
	private countdownEl: HTMLDivElement;
	private bannerEl: HTMLDivElement;
	private startEl: HTMLDivElement;
	private fpsEl: HTMLDivElement;
	private fpsText: Text;
	private fpsOn: Flag;
	private statusText: Text;
	private statusOn: Flag;
	private visible: Flag;
	private placeEl: HTMLElement;
	private lastPlace = 0;
	private popEl: HTMLDivElement;
	private popPrio = 0;
	private popUntil = 0;
	private lastLevel = 0;
	private lastBoost = false;
	private reduced = matchMedia("(prefers-reduced-motion: reduce)");

	constructor(parent: HTMLElement) {
		const placeN = h("span", "place-n", "1");
		const placeSuf = h("span", "place-suf", "st");
		const placeOf = h("span", "place-of", "/12");
		this.placeEl = h("div", "place", placeN, placeSuf, placeOf);
		const lapV = h("span", "v", "1/3");
		const timer = h("div", "timer", "0:00.000");
		const lapT = h("span", "v", "0:00.000");
		const bestT = h("span", "v", "—");
		const bestRow = h("div", "sub best", h("span", "lbl", "Best"), bestT);
		const kmh = h("span", "kmh-v", "0");

		const svgNS = "http://www.w3.org/2000/svg";
		const svg = document.createElementNS(svgNS, "svg");
		svg.setAttribute("viewBox", "0 0 120 120");
		svg.setAttribute("class", "gauge");
		const arcD = "M 22.6 97.4 A 53 53 0 1 1 97.4 97.4";
		const track = document.createElementNS(svgNS, "path");
		track.setAttribute("d", arcD);
		track.setAttribute("pathLength", "100");
		track.setAttribute("class", "gauge-track");
		const fill = document.createElementNS(svgNS, "path");
		fill.setAttribute("d", arcD);
		fill.setAttribute("pathLength", "100");
		fill.setAttribute("class", "gauge-fill");
		svg.append(track, fill);

		this.pips = h("div", "pips", h("i", "p1"), h("i", "p2"), h("i", "p3"));
		this.speedo = h(
			"div",
			"speedo",
			svg as unknown as HTMLElement,
			h("div", "kmh", kmh, h("span", "kmh-u", "km/h")),
			this.pips,
		);
		const wrong = h("div", "wrongway", h("span", "ww-icon", "↺"), "Wrong way");
		this.countdownEl = h("div", "countdown");
		this.bannerEl = h("div", "banner");
		this.startEl = h("div", "startpop");
		// Decorative echo of what the HUD already shows (place, pips, gauge).
		this.popEl = h("div", "hudpop");
		this.popEl.setAttribute("aria-hidden", "true");
		this.fpsEl = h("div", "fps");
		const status = h("div", "status");

		this.el = h(
			"div",
			"hud",
			h(
				"div",
				"hud-tl",
				this.placeEl,
				h("div", "lap chip", h("span", "lbl", "Lap"), lapV),
				this.rules.el,
			),
			h(
				"div",
				"hud-tr",
				timer,
				h("div", "sub", h("span", "lbl", "Lap"), lapT),
				bestRow,
			),
			h("div", "hud-bl", this.minimap.el),
			h("div", "hud-br", this.item.el, this.speedo),
			wrong,
			this.countdownEl,
			this.bannerEl,
			this.startEl,
			this.popEl,
			status,
		);
		parent.append(this.el, this.fpsEl);

		this.placeN = new Text(placeN);
		this.placeSuf = new Text(placeSuf);
		this.placeOf = new Text(placeOf);
		this.lapV = new Text(lapV);
		this.timer = new Text(timer);
		this.lapT = new Text(lapT);
		this.bestT = new Text(bestT);
		this.bestRow = new Flag(bestRow, "on");
		this.kmh = new Text(kmh);
		this.arc = new Prop(fill as unknown as HTMLElement, "stroke-dashoffset");
		this.boost = new Flag(this.speedo, "boost");
		this.pipOn = new Flag(this.pips, "on");
		this.wrong = new Flag(wrong, "on");
		this.fpsText = new Text(this.fpsEl);
		this.fpsOn = new Flag(this.fpsEl, "on");
		this.statusText = new Text(status);
		this.statusOn = new Flag(status, "on");
		this.visible = new Flag(this.el, "on");
	}

	show(on: boolean): void {
		this.visible.set(on);
	}

	update(s: HudState): void {
		this.placeN.set(String(s.place));
		this.placeSuf.set(ordinal(s.place));
		this.placeOf.set(`/${s.total}`);
		if (s.place !== this.lastPlace) {
			if (this.lastPlace !== 0 && s.place < this.lastPlace)
				this.pop(s.place === 1 ? "Into the lead!" : "Overtake!", "pass", 3);
			if (this.lastPlace !== 0 && !this.calm)
				this.placeEl.animate(
					[
						{ transform: "scale(1.18)", filter: "brightness(1.6)" },
						{ transform: "scale(1)", filter: "brightness(1)" },
					],
					{ duration: 320, easing: "cubic-bezier(.2,.8,.2,1)" },
				);
			this.lastPlace = s.place;
		}
		this.lapV.set(`${s.lap}/${s.laps}`);
		this.timer.set(formatTime(s.time));
		this.lapT.set(formatTime(s.lapTime));
		this.bestRow.set(s.best > 0);
		this.bestT.set(s.best > 0 ? formatTime(s.best) : "—");
		const kmh = Math.round(s.kmh);
		this.kmh.set(String(kmh));
		const frac = Math.min(1, kmh / GAUGE_MAX_KMH);
		this.arc.set((100 - Math.round(frac * 200) / 2).toFixed(1));
		this.boost.set(s.boosting);
		this.pipOn.set(s.drift !== 0 || s.driftLevel > 0);
		const lvl = Math.max(0, Math.min(3, s.driftLevel));
		// Drift tier reached, then the boost it (or a pad) fires.
		if (lvl > this.lastLevel) this.pop(DRIFT_TEXT[lvl] ?? "", `t${lvl}`, 1);
		if (s.boosting && !this.lastBoost)
			this.pop(
				"Boost!",
				this.lastLevel > 0 ? `t${this.lastLevel}` : "boost",
				2,
			);
		this.lastLevel = lvl;
		this.lastBoost = s.boosting;
		if (lvl !== this.pipLevel) {
			this.pipLevel = lvl;
			this.pips.dataset.level = String(lvl);
		}
		this.wrong.set(s.wrongWay);
	}

	countdown(text: string, go: boolean): void {
		const el = this.countdownEl;
		el.textContent = text;
		el.classList.toggle("go", go);
		el.dataset.n = text;
		const frames: Keyframe[] = this.calm
			? [
					{ opacity: 0 },
					{ opacity: 1, offset: 0.15 },
					{ opacity: 1, offset: 0.7 },
					{ opacity: 0 },
				]
			: go
				? [
						{ opacity: 0, transform: "scale(0.6) skewX(-8deg)" },
						{ opacity: 1, transform: "scale(1.08) skewX(-8deg)", offset: 0.18 },
						{ opacity: 1, transform: "scale(1) skewX(-8deg)", offset: 0.6 },
						{ opacity: 0, transform: "scale(1.5) skewX(-8deg)" },
					]
				: [
						{ opacity: 0, transform: "scale(1.9) skewX(-8deg)" },
						{ opacity: 1, transform: "scale(1) skewX(-8deg)", offset: 0.22 },
						{ opacity: 1, transform: "scale(0.94) skewX(-8deg)", offset: 0.75 },
						{ opacity: 0, transform: "scale(0.8) skewX(-8deg)" },
					];
		el.getAnimations().forEach((a) => {
			a.cancel();
		});
		el.animate(frames, {
			duration: go ? 1000 : 900,
			easing: "cubic-bezier(.2,.7,.2,1)",
			fill: "forwards",
		});
	}

	banner(title: string, sub = "", kind = ""): void {
		const el = this.bannerEl;
		el.className = `banner ${kind}`;
		el.replaceChildren(
			h("div", "banner-t", title),
			...(sub ? [h("div", "banner-s", sub)] : []),
		);
		el.getAnimations().forEach((a) => {
			a.cancel();
		});
		const frames: Keyframe[] = this.calm
			? [
					{ opacity: 0 },
					{ opacity: 1, offset: 0.1 },
					{ opacity: 1, offset: 0.85 },
					{ opacity: 0 },
				]
			: [
					{
						opacity: 0,
						transform: "translateX(-40px) skewX(-8deg)",
						letterSpacing: "0.5em",
					},
					{
						opacity: 1,
						transform: "translateX(0) skewX(-8deg)",
						letterSpacing: "0.08em",
						offset: 0.12,
					},
					{
						opacity: 1,
						transform: "translateX(6px) skewX(-8deg)",
						letterSpacing: "0.08em",
						offset: 0.85,
					},
					{
						opacity: 0,
						transform: "translateX(40px) skewX(-8deg)",
						letterSpacing: "0.08em",
					},
				];
		el.animate(frames, {
			duration: 2200,
			easing: "ease-out",
			fill: "forwards",
		});
	}

	/**
	 * Big outlined label that springs in and floats off (drift tier, boost,
	 * overtake). A lower-priority pop does not cut off a higher one that is
	 * still on screen. Calm mode / reduced motion: a plain fade.
	 */
	private pop(text: string, kind: string, prio: number): void {
		const now = performance.now();
		if (now < this.popUntil && prio < this.popPrio) return;
		this.popPrio = prio;
		this.popUntil = now + 520;
		const el = this.popEl;
		el.className = `hudpop ${kind}`;
		el.textContent = text;
		el.getAnimations().forEach((a) => {
			a.cancel();
		});
		const still = this.calm || this.reduced.matches;
		const at = (y: number, s: number, r: number) =>
			`translateX(-50%) translateY(${y}px) scale(${s}) rotate(${r}deg)`;
		const frames: Keyframe[] = still
			? [
					{ opacity: 0, transform: at(0, 1, -4) },
					{ opacity: 1, offset: 0.15 },
					{ opacity: 1, offset: 0.75 },
					{ opacity: 0, transform: at(0, 1, -4) },
				]
			: [
					{
						opacity: 0,
						transform: at(10, 0.35, -10),
						easing: "cubic-bezier(.22,1.5,.36,1)",
					},
					{ opacity: 1, transform: at(0, 1, -4), offset: 0.28 },
					{ opacity: 1, transform: at(-6, 1, -4), offset: 0.72 },
					{ opacity: 0, transform: at(-26, 0.92, -4) },
				];
		el.animate(frames, { duration: 1000, fill: "forwards" });
	}

	/** Small pop under the top edge at GO: how the launch went. */
	start(result: StartResult): void {
		const el = this.startEl;
		// Keep the launch boost's pop from stacking on this one.
		this.popPrio = 9;
		this.popUntil = performance.now() + 1400;
		el.className = `startpop ${result}`;
		el.textContent = START_TEXT[result];
		el.getAnimations().forEach((a) => {
			a.cancel();
		});
		const frames: Keyframe[] = this.calm
			? [
					{ opacity: 0 },
					{ opacity: 1, offset: 0.12 },
					{ opacity: 1, offset: 0.8 },
					{ opacity: 0 },
				]
			: result === "stall"
				? [
						{ opacity: 0, transform: "translateX(-50%) skewX(-8deg)" },
						{
							opacity: 1,
							transform: "translateX(calc(-50% - 6px)) skewX(-8deg)",
							offset: 0.06,
						},
						{
							opacity: 1,
							transform: "translateX(calc(-50% + 5px)) skewX(-8deg)",
							offset: 0.12,
						},
						{
							opacity: 1,
							transform: "translateX(calc(-50% - 3px)) skewX(-8deg)",
							offset: 0.18,
						},
						{
							opacity: 1,
							transform: "translateX(-50%) skewX(-8deg)",
							offset: 0.24,
						},
						{
							opacity: 1,
							transform: "translateX(-50%) skewX(-8deg)",
							offset: 0.8,
						},
						{ opacity: 0, transform: "translate(-50%, 8px) skewX(-8deg)" },
					]
				: [
						{
							opacity: 0,
							transform: "translate(-50%, 10px) scale(0.7) skewX(-8deg)",
						},
						{
							opacity: 1,
							transform: "translate(-50%, 0) scale(1.08) skewX(-8deg)",
							offset: 0.1,
						},
						{
							opacity: 1,
							transform: "translate(-50%, 0) scale(1) skewX(-8deg)",
							offset: 0.2,
						},
						{
							opacity: 1,
							transform: "translate(-50%, 0) scale(1) skewX(-8deg)",
							offset: 0.8,
						},
						{
							opacity: 0,
							transform: "translate(-50%, -8px) scale(1) skewX(-8deg)",
						},
					];
		el.animate(frames, {
			duration: 1600,
			easing: "ease-out",
			fill: "forwards",
		});
	}

	clearTransient(): void {
		for (const el of [this.countdownEl, this.bannerEl, this.startEl])
			el.getAnimations().forEach((a) => {
				a.cancel();
			});
		this.wrong.set(false);
		this.lastPlace = 0;
	}

	/** `gpu`: backend and adapter, shown after the rate (helps explain low fps). */
	fps(on: boolean, value: number, gpu = ""): void {
		this.fpsOn.set(on);
		if (on)
			this.fpsText.set(`${Math.round(value)} fps${gpu ? ` · ${gpu}` : ""}`);
	}

	status(text: string): void {
		this.statusOn.set(text !== "");
		this.statusText.set(text);
	}
}
