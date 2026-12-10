/**
 * Keyboard/gamepad focus navigation inside the active screen: spatial
 * up/down/left/right between focusables, with left/right adjusting sliders
 * and segmented controls in place.
 */
import type { MenuAction } from "../input/index.ts";

const FOCUSABLE =
	'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]), [tabindex="0"]';

export function focusables(root: HTMLElement): HTMLElement[] {
	return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(usable);
}

/** In the page, laid out (not hidden or collapsed) and not disabled. */
export function usable(el: HTMLElement): boolean {
	return (
		el.isConnected &&
		el.offsetParent !== null &&
		!(el as HTMLButtonElement).disabled
	);
}

/** The screen's visible, enabled [data-primary] control, if it has one. */
export function primaryOf(root: HTMLElement): HTMLElement | null {
	return focusables(root).find((el) => el.hasAttribute("data-primary")) ?? null;
}

/** Where focus goes by default: the primary control, else the first one. */
export function defaultFocus(root: HTMLElement): HTMLElement | null {
	return primaryOf(root) ?? focusables(root)[0] ?? null;
}

/** Entering a radio group lands on its checked radio. */
export function entry(el: HTMLElement): HTMLElement {
	return (
		el
			.closest('[role="radiogroup"]')
			?.querySelector<HTMLElement>('[aria-checked="true"]') ?? el
	);
}

/** The element of `list` whose box has the smallest `dist` (first on ties). */
function nearest(
	list: HTMLElement[],
	dist: (b: DOMRect) => number,
): HTMLElement | null {
	let pick: HTMLElement | null = null;
	let best = Infinity;
	for (const el of list) {
		const d = dist(el.getBoundingClientRect());
		if (d < best) {
			best = d;
			pick = el;
		}
	}
	return pick;
}

/**
 * Keeps keyboard/gamepad focus on the screen when the focused control hides,
 * disables or removes itself (a chip that hides once pressed, a button that
 * disables itself): focus moves to the nearest usable control instead of
 * dropping to the page, where arrows and pad buttons reach nothing.
 */
export class FocusKeeper {
	private last: HTMLElement | null = null;
	private rect: DOMRect | null = null;

	/** Call once per frame with the active screen's root (null: none). */
	check(screen: HTMLElement | null): void {
		const a = document.activeElement;
		if (!screen) return;
		let r: DOMRect | null;
		if (a instanceof HTMLElement && a !== document.body) {
			if (usable(a)) {
				if (a !== this.last) {
					this.last = a;
					this.rect = a.getBoundingClientRect();
				}
				return;
			}
			// Still focused but disabled (browsers keep focus on it).
			if (!screen.contains(a)) return;
			r = a.getBoundingClientRect();
		} else {
			// Focus fell to the page: rescue it only if the control went away,
			// not after a click on empty space, and only on this screen.
			const last = this.last;
			if (!last) return;
			this.last = null;
			if (usable(last) || (last.isConnected && !screen.contains(last))) return;
			r = this.rect;
		}
		this.last = null;
		if (!r) return;
		const cx = r.left + r.width / 2;
		const cy = r.top + r.height / 2;
		nearest(focusables(screen), (b) =>
			Math.hypot(b.left + b.width / 2 - cx, b.top + b.height / 2 - cy),
		)?.focus({ preventScroll: true });
	}
}

/** Returns true if the action was consumed. */
export function navigate(root: HTMLElement, action: MenuAction): boolean {
	const list = focusables(root);
	if (list.length === 0) return false;
	const cur = document.activeElement as HTMLElement | null;
	if (!cur || !root.contains(cur) || cur === root || !usable(cur)) {
		(primaryOf(root) ?? list[0])?.focus();
		return true;
	}

	if (action === "left" || action === "right") {
		const dir = action === "left" ? -1 : 1;
		if (cur instanceof HTMLInputElement && cur.type === "range") {
			const step = Number(cur.step) || 1;
			const v = Math.min(
				Number(cur.max),
				Math.max(
					Number(cur.min),
					Number(cur.value) + dir * (Number(cur.dataset.navStep) || step * 5),
				),
			);
			cur.value = String(v);
			cur.dispatchEvent(new Event("input", { bubbles: true }));
			return true;
		}
		const group = cur.closest('[role="radiogroup"]');
		if (group) {
			const radios = [...group.querySelectorAll<HTMLElement>('[role="radio"]')];
			const i = radios.indexOf(cur);
			const next = radios[i + dir];
			if (next) {
				next.click();
				next.focus();
			}
			return true;
		}
		if (cur.getAttribute("role") === "switch") {
			const on = cur.getAttribute("aria-checked") === "true";
			if (on !== dir > 0) cur.click();
			return true;
		}
	}
	if (cur instanceof HTMLInputElement && cur.type === "text") {
		if (action === "left" || action === "right") return false;
	}

	const r = cur.getBoundingClientRect();
	const cx = r.left + r.width / 2;
	const cy = r.top + r.height / 2;

	// Settings-style lists: up/down walks row by row (rows without controls
	// are skipped), landing on the control nearest horizontally; left/right
	// stays within the row.
	const row = cur.closest(".row");
	if (row && (action === "left" || action === "right")) {
		const dir = action === "left" ? -1 : 1;
		const inRow = list.filter((el) => row.contains(el));
		const next = inRow[inRow.indexOf(cur) + dir];
		next?.focus();
		return next !== undefined;
	}
	if (row && (action === "up" || action === "down")) {
		const rows = [...root.querySelectorAll<HTMLElement>(".row")].filter((el) =>
			list.some((f) => el.contains(f)),
		);
		const next =
			rows[rows.indexOf(row as HTMLElement) + (action === "up" ? -1 : 1)];
		if (next) {
			const pick = nearest(
				list.filter((el) => next.contains(el)),
				(b) => Math.abs(b.left + b.width / 2 - cx),
			);
			if (pick) entry(pick).focus();
			return true;
		}
	}
	const [ax, ay] =
		action === "up"
			? [0, -1]
			: action === "down"
				? [0, 1]
				: action === "left"
					? [-1, 0]
					: [1, 0];
	// Radios in the same group are reached with left/right only.
	const ownGroup = cur.closest('[role="radiogroup"]');
	let best: HTMLElement | null = null;
	let bestScore = Infinity;
	for (const el of list) {
		if (el === cur || cur.contains(el) || ownGroup?.contains(el)) continue;
		const b = el.getBoundingClientRect();
		const dx = b.left + b.width / 2 - cx;
		const dy = b.top + b.height / 2 - cy;
		const along = dx * ax + dy * ay;
		if (along <= 4) continue;
		// Sideways offset counts against a candidate only when it isn't in
		// line at all: a half-width button under a full-width one is straight
		// down, not off to the side. Among those in line, the one whose
		// leading edge lines up (reading order: the left one, the top one) wins.
		const overlap = ay
			? Math.min(r.right, b.right) - Math.max(r.left, b.left)
			: Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top);
		const across =
			overlap > 0
				? Math.abs(ay ? b.left - r.left : b.top - r.top) * 0.01
				: (Math.abs(dx * ay) + Math.abs(dy * ax)) * 2.5;
		const score = along + across;
		if (score < bestScore) {
			bestScore = score;
			best = el;
		}
	}
	if (!best) return false;
	entry(best).focus();
	return true;
}
