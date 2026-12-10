/** Tiny DOM helpers. No framework: build once, then write only on change. */

type Attrs = Record<string, string | number | boolean | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	attrs: Attrs | string = {},
	...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	if (typeof attrs === "string") el.className = attrs;
	else
		for (const [k, v] of Object.entries(attrs)) {
			if (v === undefined || v === false) continue;
			if (k === "class") el.className = String(v);
			else if (k === "text") el.textContent = String(v);
			else el.setAttribute(k, v === true ? "" : String(v));
		}
	for (const c of children) el.append(c);
	return el;
}

/** A menu button; its text lives in a .btn-label span (see setLabel). */
export function button(
	label: string,
	cls = "btn",
	primary = false,
): HTMLButtonElement {
	return h(
		"button",
		{ class: cls, type: "button", "data-primary": primary },
		h("span", "btn-label", label),
	);
}

/** Relabel a button() (writes only when the text changes). */
export function setLabel(b: HTMLButtonElement, text: string): void {
	const l = b.querySelector(".btn-label");
	if (l && l.textContent !== text) l.textContent = text;
}

/** A small text button. */
export function chip(label: string, cls = "chip-btn"): HTMLButtonElement {
	return h("button", { class: cls, type: "button" }, label);
}

/** Show `text` on `b` for a moment, then `idle`. */
export function flashText(b: HTMLElement, text: string, idle: string): void {
	b.textContent = text;
	setTimeout(() => {
		b.textContent = idle;
	}, 1400);
}

/** Copy `text`, then flash the outcome on the button for a moment. */
export function copyFlash(b: HTMLElement, text: string, idle: string): void {
	void navigator.clipboard?.writeText(text).then(
		() => flashText(b, "Copied", idle),
		() => flashText(b, "Copy failed", idle),
	);
}

/** A text node target that only touches the DOM when the value changes. */
export class Text {
	private last: string | null = null;
	constructor(readonly el: HTMLElement) {}
	set(v: string): void {
		if (v === this.last) return;
		this.last = v;
		this.el.textContent = v;
	}
}

/** Cached boolean class toggle. */
export class Flag {
	private last: boolean | null = null;
	constructor(
		readonly el: Element,
		readonly cls: string,
	) {}
	set(on: boolean): void {
		if (on === this.last) return;
		this.last = on;
		this.el.classList.toggle(this.cls, on);
	}
}

/** Cached CSS custom property / style writer. */
export class Prop {
	private last: string | null = null;
	constructor(
		readonly el: HTMLElement,
		readonly name: string,
	) {}
	set(v: string): void {
		if (v === this.last) return;
		this.last = v;
		this.el.style.setProperty(this.name, v);
	}
}

export function ordinal(n: number): string {
	const t = n % 100;
	if (t >= 11 && t <= 13) return "th";
	switch (n % 10) {
		case 1:
			return "st";
		case 2:
			return "nd";
		case 3:
			return "rd";
		default:
			return "th";
	}
}

/** m:ss.mmm */
export function formatTime(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
	const ms = Math.floor(seconds * 1000);
	const m = Math.floor(ms / 60000);
	const s = Math.floor(ms / 1000) % 60;
	const f = ms % 1000;
	return `${m}:${String(s).padStart(2, "0")}.${String(f).padStart(3, "0")}`;
}

/** +s.mmm or +m:ss.mmm */
export function formatGap(seconds: number): string {
	if (seconds < 60) return `+${seconds.toFixed(3)}`;
	return `+${formatTime(seconds)}`;
}
