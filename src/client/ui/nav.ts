/**
 * Keyboard/gamepad focus navigation inside the active screen: spatial
 * up/down/left/right between focusables, with left/right adjusting sliders
 * and segmented controls in place.
 */
import type { MenuAction } from "../input/index.ts";

const FOCUSABLE =
	'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]), [tabindex="0"]';

export function focusables(root: HTMLElement): HTMLElement[] {
	return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
		(el) => el.offsetParent !== null,
	);
}

/** Returns true if the action was consumed. */
export function navigate(root: HTMLElement, action: MenuAction): boolean {
	const list = focusables(root);
	if (list.length === 0) return false;
	const cur = document.activeElement as HTMLElement | null;
	if (!cur || !root.contains(cur) || cur === root) {
		(root.querySelector<HTMLElement>("[data-primary]") ?? list[0])?.focus();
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
			let pick: HTMLElement | null = null;
			let best = Infinity;
			for (const el of list) {
				if (!next.contains(el)) continue;
				const b = el.getBoundingClientRect();
				const d = Math.abs(b.left + b.width / 2 - cx);
				if (d < best) {
					best = d;
					pick = el;
				}
			}
			const g = pick?.closest('[role="radiogroup"]');
			(g?.querySelector<HTMLElement>('[aria-checked="true"]') ?? pick)?.focus();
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
	let best: HTMLElement | null = null;
	let bestScore = Infinity;
	for (const el of list) {
		if (el === cur || cur.contains(el)) continue;
		// Radios in the same group are reached with left/right only.
		const g = cur.closest('[role="radiogroup"]');
		if (g?.contains(el)) continue;
		const b = el.getBoundingClientRect();
		const dx = b.left + b.width / 2 - cx;
		const dy = b.top + b.height / 2 - cy;
		const along = dx * ax + dy * ay;
		if (along <= 4) continue;
		const across = Math.abs(dx * ay) + Math.abs(dy * ax);
		const score = along + across * 2.5;
		if (score < bestScore) {
			bestScore = score;
			best = el;
		}
	}
	if (best) {
		// Prefer the checked radio when entering a group.
		const g = best.closest('[role="radiogroup"]');
		const target =
			(g?.querySelector<HTMLElement>(
				'[aria-checked="true"]',
			) as HTMLElement | null) ?? best;
		target.focus();
		return true;
	}
	return false;
}
