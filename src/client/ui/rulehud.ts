/**
 * Race-rule HUD (see src/sim/rules.ts): the speed class and time of day as
 * small badges, the spark count, and meters for slipstream and neon glow
 * that show only while charging. Pops for slingshots, neon boosts, bump
 * trades and lost sparks. Mounted in the HUD's top-left column; styles in
 * rules.css. Labels for the rule settings live here too (shared by the solo
 * settings screen and the lobby).
 */
import {
	DRAFT_CHARGE_TICKS,
	MAX_SPARKS,
	NEON_CHARGE,
	type RaceRules,
	type RuleToggle,
	SPEED_CLASS_NAMES,
	SpeedClass,
	SURGE_CELL,
	SURGE_CELLS,
	SURGE_TAP,
	TIME_NAMES,
	TimeOfDay,
} from "../../sim/index.ts";
import type { Device } from "../input/index.ts";
import { Flag, h, Prop, Text } from "./dom.ts";

/** Label and one-line note per toggle, in settings order. */
export const RULE_INFO: readonly [RuleToggle, string, string][] = [
	[
		"sparks",
		"Sparks",
		"Collect up to 10 for top speed. Bumps and hits knock them loose.",
	],
	["draft", "Slipstream", "Tuck in behind a kart to charge a slingshot boost."],
	[
		"chain",
		"Boost chain",
		"Boosts add up, and drifts charge faster while boosting.",
	],
	[
		"bumpTrade",
		"Bump trade",
		"Win a side bump for a mini-boost (and a spark).",
	],
	["neon", "Neon lanes", "Night: ride the glowing lanes to charge a boost."],
	[
		"headlights",
		"Headlights",
		"Night: items and hazards only show in your lights.",
	],
	[
		"power",
		"Item power",
		"Grab more pods while holding an item to level it up (max 3).",
	],
	[
		"surge",
		"Surge",
		"Style fills a 3-cell meter: tap Q to boost, hold to shield.",
	],
];

export const SPEED_CLASS_NOTE =
	"Breeze is gentle, Gale is standard, Storm and Tempest are fast and twitchy.";
export const TIME_NOTE =
	"By track: some tracks race at night. Dusk: night falls on the last lap.";

/** "Tempest · Night · Sparks, Slipstream" (empty for the default rules). */
export function rulesSummary(r: RaceRules): string {
	const parts: string[] = [];
	if (r.speedClass !== SpeedClass.Gale)
		parts.push(SPEED_CLASS_NAMES[r.speedClass] ?? "");
	if (r.time !== TimeOfDay.Day) parts.push(TIME_NAMES[r.time] ?? "");
	const on = RULE_INFO.filter(([k]) => r[k]).map(([, label]) => label);
	if (on.length) parts.push(on.join(", "));
	return parts.join(" · ");
}

export interface RuleHudState {
	rules: RaceRules;
	/** It is night right now (night mechanics live). */
	night: boolean;
	sparks: number;
	draft: number;
	glow: number;
	/** KartState.bumpCool and boost, to spot bump trades. */
	bumpCool: number;
	boost: number;
	/** Surge meter units and button hold ticks (rules.surge). */
	surge: number;
	surgeHold: number;
	device: Device;
}

export class RuleHud {
	readonly el: HTMLDivElement;
	private badge: Text;
	private badgeOn: Flag;
	private sparksEl: HTMLElement;
	private sparksOn: Flag;
	private sparksN: Text;
	private sparksFill: Prop;
	private draftOn: Flag;
	private draftFill: Prop;
	private glowOn: Flag;
	private glowFill: Prop;
	private surgeEl: HTMLElement;
	private surgeOn: Flag;
	private shieldOn: Flag;
	private surgeCells: Prop[] = [];
	private surgeKey: Text;
	private surgeDevice: Device | null = null;
	private lastSurge = 0;
	private pop: HTMLElement;
	private lastSparks = -1;
	private lastDraft = 0;
	private lastGlow = 0;
	private lastCool = 0;
	private lastBoost = 0;
	calm = false;
	/** Touch: the surge meter is the button (held = true). */
	onSurge: (held: boolean) => void = () => {};

	constructor() {
		const badge = h("div", "rh-badge");
		const sparksN = h("span", "rh-n", "0");
		const sparksBar = h("i", "rh-fill");
		this.sparksEl = h(
			"div",
			"rh-sparks",
			h("span", "rh-gem", "◆"),
			sparksN,
			h("span", "rh-bar", sparksBar),
		);
		const draftBar = h("i", "rh-fill");
		const draft = h(
			"div",
			"rh-meter draft",
			h("span", "rh-lbl", "Slipstream"),
			h("span", "rh-bar", draftBar),
		);
		const glowBar = h("i", "rh-fill");
		const glow = h(
			"div",
			"rh-meter glow",
			h("span", "rh-lbl", "Neon"),
			h("span", "rh-bar", glowBar),
		);
		const cells: HTMLElement[] = [];
		for (let i = 0; i < SURGE_CELLS; i++) {
			const fill = h("i", "rh-sfill");
			cells.push(h("span", "rh-cell", fill));
			this.surgeCells.push(new Prop(fill, "--f"));
		}
		const surgeKey = h("kbd", "rh-key", "Q");
		this.surgeEl = h(
			"div",
			{ class: "rh-surge", role: "button", "aria-label": "Surge" },
			h("span", "rh-lbl", "Surge"),
			h("span", "rh-cells", ...cells),
			surgeKey,
		);
		this.surgeKey = new Text(surgeKey);
		const release = (e: Event) => {
			if (this.surgeDevice !== "touch") return;
			e.preventDefault();
			this.onSurge(false);
		};
		this.surgeEl.addEventListener("pointerdown", (e) => {
			if (this.surgeDevice !== "touch") return;
			e.preventDefault();
			e.stopPropagation();
			this.onSurge(true);
		});
		this.surgeEl.addEventListener("pointerup", release);
		this.surgeEl.addEventListener("pointercancel", release);
		this.surgeEl.addEventListener("pointerleave", release);
		this.pop = h("div", "rh-pop");
		this.el = h(
			"div",
			"rulehud",
			badge,
			this.sparksEl,
			draft,
			glow,
			this.surgeEl,
			this.pop,
		);
		this.surgeOn = new Flag(this.surgeEl, "on");
		this.shieldOn = new Flag(this.surgeEl, "shield");
		this.badge = new Text(badge);
		this.badgeOn = new Flag(badge, "on");
		this.sparksOn = new Flag(this.sparksEl, "on");
		this.sparksN = new Text(sparksN);
		this.sparksFill = new Prop(sparksBar, "--f");
		this.draftOn = new Flag(draft, "on");
		this.draftFill = new Prop(draftBar, "--f");
		this.glowOn = new Flag(glow, "on");
		this.glowFill = new Prop(glowBar, "--f");
	}

	reset(): void {
		this.lastSparks = -1;
		this.lastDraft = 0;
		this.lastGlow = 0;
		this.lastSurge = 0;
	}

	update(s: RuleHudState): void {
		const r = s.rules;
		const parts: string[] = [];
		if (r.speedClass !== SpeedClass.Gale)
			parts.push(SPEED_CLASS_NAMES[r.speedClass] ?? "");
		if (s.night) parts.push("Night");
		this.badge.set(parts.join(" · "));
		this.badgeOn.set(parts.length > 0);

		this.sparksOn.set(r.sparks);
		if (r.sparks) {
			this.sparksN.set(String(s.sparks));
			this.sparksFill.set(String(s.sparks / MAX_SPARKS));
			if (this.lastSparks >= 0 && s.sparks !== this.lastSparks) {
				const lost = s.sparks < this.lastSparks;
				this.flash(this.sparksEl, lost ? "lose" : "gain");
				if (lost) this.say(`−${this.lastSparks - s.sparks} ◆`, "lose");
			}
			this.lastSparks = s.sparks;
		}

		const d = r.draft ? s.draft / DRAFT_CHARGE_TICKS : 0;
		this.draftOn.set(d > 0.04);
		this.draftFill.set(d.toFixed(3));
		if (r.draft && this.lastDraft > 0.9 && s.draft === 0)
			this.say("Slingshot!", "draft");
		this.lastDraft = d;

		const g = r.neon && s.night ? s.glow / NEON_CHARGE : 0;
		this.glowOn.set(g > 0.04);
		this.glowFill.set(g.toFixed(3));
		if (this.lastGlow > 0.85 && s.glow === 0 && g === 0 && s.night)
			this.say("Neon boost!", "glow");
		this.lastGlow = g;

		// A trade starts both karts' bump cooldown; the winner gets a boost
		// (or surge, with that rule).
		const paid = r.surge ? s.surge > this.lastSurge : s.boost > this.lastBoost;
		if (r.bumpTrade && s.bumpCool > this.lastCool && paid)
			this.say("Bump won!", "trade");

		this.surgeOn.set(r.surge);
		if (r.surge) {
			if (s.device !== this.surgeDevice) {
				this.surgeDevice = s.device;
				this.surgeEl.classList.toggle("tap", s.device === "touch");
				this.surgeKey.set(
					s.device === "gamepad" ? "▲" : s.device === "touch" ? "" : "Q",
				);
			}
			for (let i = 0; i < SURGE_CELLS; i++) {
				const f = Math.max(0, Math.min(1, s.surge / SURGE_CELL - i));
				this.surgeCells[i]?.set(f.toFixed(3));
			}
			this.surgeEl.classList.toggle("ready", s.surge >= SURGE_CELL);
			this.shieldOn.set(s.surgeHold > SURGE_TAP && s.surge > 0);
			// A full cell just banked.
			if (
				Math.floor(s.surge / SURGE_CELL) >
				Math.floor(this.lastSurge / SURGE_CELL)
			)
				this.flash(this.surgeEl, "gain");
			this.lastSurge = s.surge;
		}
		this.lastCool = s.bumpCool;
		this.lastBoost = s.boost;
	}

	/** A short pop under the meters ("Bump won!", "Slingshot!"). */
	say(text: string, kind: string): void {
		const el = this.pop;
		el.className = `rh-pop ${kind}`;
		el.textContent = text;
		el.getAnimations().forEach((a) => {
			a.cancel();
		});
		el.animate(
			this.calm
				? [{ opacity: 1 }, { opacity: 1, offset: 0.8 }, { opacity: 0 }]
				: [
						{ opacity: 0, transform: "translateY(6px) scale(0.8)" },
						{
							opacity: 1,
							transform: "translateY(0) scale(1.06)",
							offset: 0.12,
						},
						{ opacity: 1, transform: "scale(1)", offset: 0.75 },
						{ opacity: 0, transform: "translateY(-6px)" },
					],
			{ duration: 1200, easing: "ease-out", fill: "forwards" },
		);
	}

	private flash(el: HTMLElement, kind: string): void {
		if (this.calm) return;
		el.animate(
			kind === "lose"
				? [
						{
							transform: "translateX(-4px)",
							filter: "brightness(1.8) hue-rotate(140deg)",
						},
						{ transform: "translateX(3px)", offset: 0.3 },
						{ transform: "translateX(0)", filter: "none" },
					]
				: [
						{ transform: "scale(1.25)", filter: "brightness(1.8)" },
						{ transform: "scale(1)" },
					],
			{ duration: 300, easing: "ease-out" },
		);
	}
}
