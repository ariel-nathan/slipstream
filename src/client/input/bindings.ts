/**
 * Rebindable controls. Each action has one keyboard key (a KeyboardEvent.code)
 * and one gamepad button (a standard-mapping index). While an action keeps
 * its default, a few extra keys/buttons also work (W / S, Shift, A / B,
 * LB...), so the defaults match the README; rebinding an action drops them.
 *
 * Fixed, never rebindable: steering (arrows + A D, stick + d-pad left/right),
 * menu navigation, and Esc / Start, which always pause.
 */

export type Action =
	| "accel"
	| "brake"
	| "drift"
	| "item"
	| "surge"
	| "reset"
	| "pause";
export const ACTIONS: readonly Action[] = [
	"accel",
	"brake",
	"drift",
	"item",
	"surge",
	"reset",
	"pause",
];
export const ACTION_LABEL: Record<Action, string> = {
	accel: "Accelerate",
	brake: "Brake / reverse",
	drift: "Drift",
	item: "Use item",
	surge: "Surge (race rule)",
	reset: "Reset",
	pause: "Pause",
};

export interface Bindings {
	key: Record<Action, string>;
	pad: Record<Action, number>;
}

/** Standard gamepad button indices. */
export const GP = {
	A: 0,
	B: 1,
	X: 2,
	Y: 3,
	LB: 4,
	RB: 5,
	LT: 6,
	RT: 7,
	Back: 8,
	Start: 9,
	LS: 10,
	RS: 11,
	Up: 12,
	Down: 13,
	Left: 14,
	Right: 15,
	Home: 16,
} as const;

const DEFAULT: Bindings = {
	key: {
		accel: "ArrowUp",
		brake: "ArrowDown",
		drift: "Space",
		item: "KeyE",
		surge: "KeyQ",
		reset: "KeyR",
		pause: "KeyP",
	},
	pad: {
		accel: GP.RT,
		brake: GP.LT,
		drift: GP.RB,
		item: GP.X,
		// D-pad up: the only face/shoulder buttons left would take LB, A or B
		// away from their default extras.
		surge: GP.Up,
		reset: GP.Y,
		pause: GP.Back,
	},
};

const KEY_EXTRAS: Record<Action, readonly string[]> = {
	accel: ["KeyW"],
	brake: ["KeyS"],
	drift: ["ShiftLeft", "ShiftRight"],
	item: [],
	surge: [],
	reset: [],
	pause: [],
};
const PAD_EXTRAS: Record<Action, readonly number[]> = {
	accel: [GP.A],
	brake: [GP.B],
	drift: [GP.LB],
	item: [],
	surge: [],
	reset: [],
	pause: [],
};

/** Always pause; also cancel a rebind. */
export const PAUSE_KEY = "Escape";
export const PAUSE_PAD = GP.Start;

/** Keys that can't be bound: steering, focus, cancel and modifiers. */
const RESERVED_KEYS = new Set([
	PAUSE_KEY,
	"Tab",
	"ArrowLeft",
	"ArrowRight",
	"KeyA",
	"KeyD",
	"ControlLeft",
	"ControlRight",
	"AltLeft",
	"AltRight",
	"MetaLeft",
	"MetaRight",
	"OSLeft",
	"OSRight",
	"ContextMenu",
	"CapsLock",
]);
const RESERVED_PAD = new Set<number>([PAUSE_PAD, GP.Left, GP.Right, GP.Home]);

export function bindableKey(code: string): boolean {
	return code !== "" && !RESERVED_KEYS.has(code);
}
export function bindablePad(index: number): boolean {
	return Number.isInteger(index) && index >= 0 && !RESERVED_PAD.has(index);
}

export function defaultBindings(): Bindings {
	return { key: { ...DEFAULT.key }, pad: { ...DEFAULT.pad } };
}

export function isDefault(b: Bindings): boolean {
	return ACTIONS.every(
		(a) => b.key[a] === DEFAULT.key[a] && b.pad[a] === DEFAULT.pad[a],
	);
}

/** Bindings from untrusted storage: anything missing or invalid is the default. */
export function sanitizeBindings(raw: unknown): Bindings {
	const b = defaultBindings();
	if (!raw || typeof raw !== "object") return b;
	const r = raw as {
		key?: Record<string, unknown>;
		pad?: Record<string, unknown>;
	};
	for (const a of ACTIONS) {
		const k = r.key?.[a];
		const p = r.pad?.[a];
		if (typeof k === "string" && bindableKey(k)) b.key[a] = k;
		if (typeof p === "number" && bindablePad(p)) b.pad[a] = p;
	}
	// Two actions on one input (hand-edited storage): keep the first.
	for (const kind of ["key", "pad"] as const) {
		const seen = new Set<string | number>();
		for (const a of ACTIONS) {
			const v = b[kind][a];
			if (seen.has(v)) {
				b.key = { ...DEFAULT.key };
				b.pad = { ...DEFAULT.pad };
				return b;
			}
			seen.add(v);
		}
	}
	return b;
}

/**
 * Bind `action` to `value`; an action that already had it takes this
 * action's previous binding (a swap), so nothing is ever left unbound.
 */
export function rebind(
	b: Bindings,
	kind: "key" | "pad",
	action: Action,
	value: string | number,
): void {
	const map = b[kind] as Record<Action, string | number>;
	const old = map[action];
	for (const other of ACTIONS)
		if (other !== action && map[other] === value) map[other] = old;
	map[action] = value;
}

export interface Resolved {
	key: Record<Action, string[]>;
	pad: Record<Action, number[]>;
}

/** Every key / button that triggers each action (binding plus default extras). */
export function resolve(b: Bindings): Resolved {
	const keyTaken = new Set(Object.values(b.key));
	const padTaken = new Set(Object.values(b.pad));
	const out: Resolved = {
		key: {
			accel: [],
			brake: [],
			drift: [],
			item: [],
			surge: [],
			reset: [],
			pause: [],
		},
		pad: {
			accel: [],
			brake: [],
			drift: [],
			item: [],
			surge: [],
			reset: [],
			pause: [],
		},
	};
	for (const a of ACTIONS) {
		out.key[a].push(b.key[a]);
		if (b.key[a] === DEFAULT.key[a])
			for (const k of KEY_EXTRAS[a]) if (!keyTaken.has(k)) out.key[a].push(k);
		out.pad[a].push(b.pad[a]);
		if (b.pad[a] === DEFAULT.pad[a])
			for (const p of PAD_EXTRAS[a]) if (!padTaken.has(p)) out.pad[a].push(p);
	}
	return out;
}
