/** Player settings, persisted in localStorage. */
import {
	type Bindings,
	defaultBindings,
	sanitizeBindings,
} from "../input/bindings.ts";

export type Quality = "low" | "high";
export type TouchSteer = "follow" | "halves";
/** Keyboard and d-pad steering: smooth two-stage ramp, or the original linear one. */
export type KeyboardSteer = "smooth" | "classic";
/** Mouse sensitivity multiplier range (Settings slider, log scale). */
export const MOUSE_SENS_MIN = 0.25;
export const MOUSE_SENS_MAX = 4;

export interface Settings {
	quality: Quality;
	/** Reduce flashing, shake and big motion. */
	calm: boolean;
	/** Hold the throttle for keyboard and gamepad (touch always accelerates). */
	autoAccel: boolean;
	/** 0..1 */
	volume: number;
	muted: boolean;
	name: string;
	showFps: boolean;
	touchSteer: TouchSteer;
	/** Item pods and items in races (off = pure racing). */
	items: boolean;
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

export const isMobile = /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(
	navigator.userAgent,
);

function defaults(): Settings {
	return {
		quality: isMobile ? "low" : "high",
		calm: matchMedia("(prefers-reduced-motion: reduce)").matches,
		autoAccel: false,
		volume: 0.7,
		muted: false,
		name: "You",
		showFps: false,
		touchSteer: "follow",
		items: true,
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
		if (p.quality === "low" || p.quality === "high") s.quality = p.quality;
		if (typeof p.calm === "boolean") s.calm = p.calm;
		if (typeof p.autoAccel === "boolean") s.autoAccel = p.autoAccel;
		if (typeof p.volume === "number" && p.volume >= 0 && p.volume <= 1)
			s.volume = p.volume;
		if (typeof p.muted === "boolean") s.muted = p.muted;
		if (typeof p.name === "string") s.name = cleanName(p.name);
		if (typeof p.showFps === "boolean") s.showFps = p.showFps;
		if (p.touchSteer === "follow" || p.touchSteer === "halves")
			s.touchSteer = p.touchSteer;
		if (typeof p.items === "boolean") s.items = p.items;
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

export function cleanName(name: string): string {
	const n = name.replace(/\s+/g, " ").trim().slice(0, 16);
	return n || "You";
}
