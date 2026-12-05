/**
 * Button glyphs that match the player's hardware: the pad family comes from
 * Gamepad.id (Xbox, PlayStation, Switch Pro, or generic standard mapping) and
 * keyboard labels follow the physical layout where the browser exposes it.
 * Glyphs are plain <kbd> elements styled in CSS (PlayStation shapes are tiny
 * inline SVGs), so they inherit size and colour from where they are used.
 */
import { h } from "../ui/dom.ts";
import {
	type Action,
	type Bindings,
	defaultBindings,
	GP,
	PAUSE_KEY,
	PAUSE_PAD,
} from "./bindings.ts";
import type { Device } from "./index.ts";

export type PadFamily = "xbox" | "playstation" | "switch" | "generic";

/** Pad family from a Gamepad.id (vendor ids: 045e Microsoft, 054c Sony, 057e Nintendo). */
export function padFamily(id: string): PadFamily {
	const s = id.toLowerCase();
	// Vendor ids first; then names ("Xbox Wireless Controller" before the
	// DualShock 4's bare "Wireless Controller").
	if (/054c/.test(s)) return "playstation";
	if (/057e/.test(s)) return "switch";
	if (/045e|xbox|xinput/.test(s)) return "xbox";
	if (/playstation|dualshock|dualsense|wireless controller/.test(s))
		return "playstation";
	if (/nintendo|pro controller|joy-con/.test(s)) return "switch";
	return "generic";
}

const FACE: Record<PadFamily, readonly string[]> = {
	xbox: ["A", "B", "X", "Y"],
	generic: ["A", "B", "X", "Y"],
	// Standard mapping is positional: 0 is the bottom face button.
	switch: ["B", "A", "Y", "X"],
	playstation: ["Cross", "Circle", "Square", "Triangle"],
};
const OTHER: Record<PadFamily, readonly string[]> = {
	xbox: ["LB", "RB", "LT", "RT", "View", "Menu", "LS", "RS"],
	generic: ["LB", "RB", "LT", "RT", "Select", "Start", "LS", "RS"],
	switch: ["L", "R", "ZL", "ZR", "−", "+", "LS", "RS"],
	playstation: ["L1", "R1", "L2", "R2", "Create", "Options", "L3", "R3"],
};
const DPAD = ["Up", "Down", "Left", "Right"] as const;
const HOME: Record<PadFamily, string> = {
	xbox: "Guide",
	generic: "Home",
	switch: "Home",
	playstation: "PS",
};

let family: PadFamily = "xbox";
let bindings: Bindings = defaultBindings();
let layout: Map<string, string> | null = null;
const listeners = new Set<() => void>();
const changed = () => {
	for (const f of listeners) f();
};

/** Called whenever glyphs would render differently (pad family, bindings, layout). */
export function onGlyphsChange(f: () => void): void {
	listeners.add(f);
}

export function setPadFamily(f: PadFamily): void {
	if (f === family) return;
	family = f;
	changed();
}
export function getPadFamily(): PadFamily {
	return family;
}

export function setGlyphBindings(b: Bindings): void {
	bindings = b;
	changed();
}

/** Mouse steering on: keyboard-device hints show the mouse for steer, go and drift. */
let mouseSteer = false;
export function setGlyphMouse(on: boolean): void {
	if (on === mouseSteer) return;
	mouseSteer = on;
	changed();
}

/** Read the physical keyboard layout once (Chromium only; elsewhere US labels). */
export function loadKeyboardLayout(): void {
	const kb = (
		navigator as Navigator & {
			keyboard?: { getLayoutMap?: () => Promise<Map<string, string>> };
		}
	).keyboard;
	kb?.getLayoutMap?.().then(
		(m) => {
			layout = m;
			changed();
		},
		() => {},
	);
}

/** Text name of a gamepad button, for labels and screen readers. */
export function padLabel(i: number, f: PadFamily = family): string {
	if (i >= 0 && i < 4) return FACE[f][i] as string;
	if (i >= 4 && i < 12) return OTHER[f][i - 4] as string;
	if (i >= GP.Up && i <= GP.Right) return `D-pad ${DPAD[i - GP.Up]}`;
	if (i === GP.Home) return HOME[f];
	return `Button ${i}`;
}

const KEY_NAMES: Record<string, string> = {
	ArrowUp: "↑",
	ArrowDown: "↓",
	ArrowLeft: "←",
	ArrowRight: "→",
	Space: "Space",
	ShiftLeft: "Shift",
	ShiftRight: "Shift",
	Enter: "Enter",
	NumpadEnter: "Enter",
	Escape: "Esc",
	Backspace: "Backspace",
	Delete: "Del",
	Insert: "Ins",
	PageUp: "PgUp",
	PageDown: "PgDn",
	Minus: "-",
	Equal: "=",
	BracketLeft: "[",
	BracketRight: "]",
	Backslash: "\\",
	IntlBackslash: "\\",
	Semicolon: ";",
	Quote: "'",
	Comma: ",",
	Period: ".",
	Slash: "/",
	Backquote: "`",
};

/** Short label for a KeyboardEvent.code, in the player's layout when known. */
export function keyLabel(code: string): string {
	const local = layout?.get(code);
	if (local?.trim()) return local.length === 1 ? local.toUpperCase() : local;
	const named = KEY_NAMES[code];
	if (named) return named;
	if (/^Key[A-Z]$/.test(code)) return code.slice(3);
	if (/^Digit\d$/.test(code)) return code.slice(5);
	if (code.startsWith("Numpad")) return `Num ${code.slice(6)}`;
	return code;
}

export function keyGlyph(code: string): HTMLElement {
	const label = keyLabel(code);
	return h("kbd", { class: label.length > 1 ? "key wide" : "key" }, label);
}

const SVG = "http://www.w3.org/2000/svg";
/** PlayStation face shapes, drawn in a 10x10 box. */
const PS_SHAPES: readonly string[] = [
	"M2.2 2.2l5.6 5.6M7.8 2.2l-5.6 5.6",
	"M5 1.6a3.4 3.4 0 1 0 0.001 0z",
	"M2 2h6v6H2z",
	"M5 1.6l3.6 6.2H1.4z",
];
/** D-pad: one arm highlighted. */
const DPAD_ARM: readonly string[] = [
	"M3.6 0.6h2.8v3H3.6z",
	"M3.6 6.4h2.8v3H3.6z",
	"M0.6 3.6h3v2.8h-3z",
	"M6.4 3.6h3v2.8h-3z",
];

function svg(paths: readonly string[], fillIndex = -1): SVGSVGElement {
	const s = document.createElementNS(SVG, "svg");
	s.setAttribute("viewBox", "0 0 10 10");
	s.setAttribute("aria-hidden", "true");
	for (const [i, d] of paths.entries()) {
		const p = document.createElementNS(SVG, "path");
		p.setAttribute("d", d);
		if (fillIndex >= 0) p.setAttribute("class", i === fillIndex ? "on" : "");
		s.append(p);
	}
	return s;
}

/** A gamepad button glyph in the current pad family's style. */
export function padGlyph(i: number, f: PadFamily = family): HTMLElement {
	const label = padLabel(i, f);
	const el = h("kbd", {
		class: "pad",
		"data-fam": f,
		"data-btn": i,
		"aria-label": label,
		title: label,
	});
	if (i >= 0 && i < 4) {
		el.classList.add("face");
		if (f === "playstation") el.append(svg([PS_SHAPES[i] as string]));
		else el.textContent = label;
	} else if (i >= GP.Up && i <= GP.Right) {
		el.classList.add("dpad");
		el.append(svg(DPAD_ARM, i - GP.Up));
	} else {
		el.textContent = label;
		if (label.length > 2) el.classList.add("wide");
	}
	return el;
}

/** The left stick (steering). */
export function stickGlyph(): HTMLElement {
	const el = h("kbd", {
		class: "pad face stick",
		"aria-label": "Left stick",
		title: "Left stick",
	});
	el.append(
		svg(["M5 1.2a3.8 3.8 0 1 0 0.001 0z", "M5 3.3a1.7 1.7 0 1 0 0.001 0z"], 1),
	);
	return el;
}

/** Mouse outline, then left, right and middle (wheel) buttons. */
const MOUSE: readonly string[] = [
	"M5 0.8C3.1 0.8 2.2 2 2.2 3.8v2.6c0 1.7 1.2 2.8 2.8 2.8s2.8-1.1 2.8-2.8V3.8C7.8 2 6.9 0.8 5 0.8z",
	"M4.6 1.5C3.4 1.6 2.9 2.5 2.9 3.8v0.6h1.7z",
	"M5.4 1.5c1.2 0.1 1.7 1 1.7 2.3v0.6H5.4z",
	"M4.7 2.1h0.6v1.6h-0.6z",
];
const MOUSE_LABEL = {
	left: "Left mouse button",
	right: "Right mouse button",
	middle: "Middle mouse button",
	move: "Move the mouse",
} as const;

/** A mouse with one button lit, or "move" (sideways motion: steering). */
export function mouseGlyph(b: keyof typeof MOUSE_LABEL): HTMLElement {
	const label = MOUSE_LABEL[b];
	const el = h("kbd", {
		class: "pad mouse",
		"aria-label": label,
		title: label,
	});
	const lit = b === "left" ? 1 : b === "right" ? 2 : b === "middle" ? 3 : -1;
	el.append(svg(MOUSE, lit));
	if (b === "move") el.append(h("span", "", "↔"));
	return el;
}

/** Steering glyphs for keyboard hints: the mouse when mouse steering is on. */
export function steerGlyphs(): HTMLElement[] {
	return mouseSteer
		? [mouseGlyph("move")]
		: [keyGlyph("ArrowLeft"), keyGlyph("ArrowRight")];
}

/** Glyph for a bound action on a device (keyboard, gamepad; touch gets a word). */
export function actionGlyph(a: Action, d: Device): HTMLElement {
	if (d === "gamepad") return padGlyph(bindings.pad[a]);
	if (d === "keyboard" && mouseSteer && (a === "accel" || a === "drift"))
		return mouseGlyph(a === "accel" ? "left" : "right");
	if (d === "touch")
		return h(
			"kbd",
			"key wide",
			a === "drift"
				? "Drift"
				: a === "brake"
					? "Brake"
					: a === "item"
						? "Item"
						: a,
		);
	return keyGlyph(bindings.key[a]);
}

/** Fixed menu buttons: confirm (A / Enter), back (B / Esc), pause (Start / Esc). */
export function menuGlyph(
	m: "confirm" | "back" | "pause",
	d: Device,
): HTMLElement {
	if (d === "gamepad")
		return padGlyph(m === "confirm" ? GP.A : m === "back" ? GP.B : PAUSE_PAD);
	return keyGlyph(m === "confirm" ? "Enter" : PAUSE_KEY);
}
