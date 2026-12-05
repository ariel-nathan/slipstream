/** Player settings, persisted in localStorage. */

import { cleanName as cleanWireName } from "../../net/protocol.ts";
import { cleanRules, type RaceRules } from "../../sim/index.ts";
import {
	type Bindings,
	defaultBindings,
	sanitizeBindings,
} from "../input/bindings.ts";
import type { QualitySetting } from "../quality.ts";

export type TouchSteer = "follow" | "halves";
export type TouchSize = "s" | "m" | "l";
/** Keyboard and d-pad steering: smooth two-stage ramp, or the original linear one. */
export type KeyboardSteer = "smooth" | "classic";
/** Mouse sensitivity multiplier range (Settings slider, log scale). */
export const MOUSE_SENS_MIN = 0.25;
export const MOUSE_SENS_MAX = 4;

export interface Settings {
	/**
	 * Graphics quality. Auto picks a tier from the device and adapts the
	 * resolution to the frame rate (see quality.ts). Replaces the old stored
	 * "quality" (low/high), which was almost always just the default.
	 */
	graphics: QualitySetting;
	/** Reduce flashing, shake and big motion. */
	calm: boolean;
	/** Hold the throttle for keyboard and gamepad (touch always accelerates). */
	autoAccel: boolean;
	/** 0..1 */
	volume: number;
	/** Music level 0..1, under the master volume (0 = no music at all). */
	musicVolume: number;
	muted: boolean;
	name: string;
	showFps: boolean;
	touchSteer: TouchSteer;
	/** On-screen touch button size. */
	touchSize: TouchSize;
	/** On-screen touch button opacity, 0.3..1. */
	touchOpacity: number;
	/** Touch buttons on the left, steering on the right. */
	touchLeft: boolean;
	/** Item pods and items in races (off = pure racing). */
	items: boolean;
	/** Solo race rules: speed class, time of day, optional mechanics. */
	rules: RaceRules;
	/** First-race tips already shown (each is shown once ever). */
	tips: string[];
	/** Gamepad rumble (independent of calm mode: it isn't visual). */
	vibration: boolean;
	/** Rebound keys and gamepad buttons (see input/bindings.ts). */
	bindings: Bindings;
	keyboardSteer: KeyboardSteer;
	/** Steer with the mouse (Pointer Lock while racing; see input/mouse.ts). */
	mouseSteer: boolean;
	/** Mouse steering sensitivity multiplier (MOUSE_SENS_MIN..MAX). */
	mouseSens: number;
	/** Race against your best lap on this track. */
	ghost: boolean;
}

const KEY = "slipstream.settings.v1";

/** Phone or tablet (iPadOS Safari reports a desktop Mac, but with touch). */
export const isMobile =
	/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(navigator.userAgent) ||
	(/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

function defaults(): Settings {
	return {
		graphics: "auto",
		calm: matchMedia("(prefers-reduced-motion: reduce)").matches,
		autoAccel: false,
		volume: 0.7,
		musicVolume: 0.6,
		muted: false,
		name: "You",
		showFps: false,
		touchSteer: "follow",
		touchSize: "m",
		touchOpacity: 0.8,
		touchLeft: false,
		items: true,
		rules: cleanRules(null),
		tips: [],
		vibration: true,
		bindings: defaultBindings(),
		keyboardSteer: "smooth",
		mouseSteer: false,
		mouseSens: 1,
		ghost: false,
	};
}

export function loadSettings(): Settings {
	const s = defaults();
	try {
		const raw = localStorage.getItem(KEY);
		if (!raw) return s;
		const p = JSON.parse(raw) as Partial<Settings>;
		if (
			p.graphics === "auto" ||
			p.graphics === "low" ||
			p.graphics === "medium" ||
			p.graphics === "high"
		)
			s.graphics = p.graphics;
		if (typeof p.calm === "boolean") s.calm = p.calm;
		if (typeof p.autoAccel === "boolean") s.autoAccel = p.autoAccel;
		if (typeof p.volume === "number" && p.volume >= 0 && p.volume <= 1)
			s.volume = p.volume;
		if (
			typeof p.musicVolume === "number" &&
			p.musicVolume >= 0 &&
			p.musicVolume <= 1
		)
			s.musicVolume = p.musicVolume;
		if (typeof p.muted === "boolean") s.muted = p.muted;
		if (typeof p.name === "string") s.name = cleanName(p.name);
		if (typeof p.showFps === "boolean") s.showFps = p.showFps;
		if (p.touchSteer === "follow" || p.touchSteer === "halves")
			s.touchSteer = p.touchSteer;
		if (p.touchSize === "s" || p.touchSize === "m" || p.touchSize === "l")
			s.touchSize = p.touchSize;
		if (
			typeof p.touchOpacity === "number" &&
			p.touchOpacity >= 0.3 &&
			p.touchOpacity <= 1
		)
			s.touchOpacity = p.touchOpacity;
		if (typeof p.touchLeft === "boolean") s.touchLeft = p.touchLeft;
		if (typeof p.items === "boolean") s.items = p.items;
		if (p.rules && typeof p.rules === "object") s.rules = cleanRules(p.rules);
		if (typeof p.ghost === "boolean") s.ghost = p.ghost;
		if (Array.isArray(p.tips))
			s.tips = p.tips.filter((t): t is string => typeof t === "string");
		if (typeof p.vibration === "boolean") s.vibration = p.vibration;
		s.bindings = sanitizeBindings(p.bindings);
		if (p.keyboardSteer === "smooth" || p.keyboardSteer === "classic")
			s.keyboardSteer = p.keyboardSteer;
		if (typeof p.mouseSteer === "boolean") s.mouseSteer = p.mouseSteer;
		if (
			typeof p.mouseSens === "number" &&
			p.mouseSens >= MOUSE_SENS_MIN &&
			p.mouseSens <= MOUSE_SENS_MAX
		)
			s.mouseSens = p.mouseSens;
	} catch {
		// Corrupt or blocked storage: fall back to defaults.
	}
	return s;
}

export function saveSettings(s: Settings): void {
	try {
		localStorage.setItem(KEY, JSON.stringify(s));
	} catch {
		// Private mode / quota: settings just won't persist.
	}
}

/** The local driver name: the rooms' rules (net/protocol cleanName), "You" if blank. */
export function cleanName(name: string): string {
	return name.trim() ? cleanWireName(name) : "You";
}
