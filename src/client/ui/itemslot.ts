/**
 * HUD item slot, beside the speed gauge: the held item's icon, a short roll
 * through the icons on pickup, and the key that uses it. On touch the slot
 * itself is the button.
 */
import type { Device } from "../input/index.ts";
import { h, Text } from "./dom.ts";

/** Matches sim Item: 1 Gust, 2 Eddy, 3 Tailwind. */
const NAMES = ["", "Gust", "Eddy", "Tailwind"] as const;

const ICONS = [
	"",
	// Gust: a ball of air with two swirl arcs trailing it.
	`<circle cx="30" cy="24" r="9"/><path d="M7 17c6-5 13-6 18-3"/><path d="M5 27c7 3 13 3 19 0"/><path d="M11 36c5 2 10 1 14-2"/>`,
	// Eddy: a squat whirl of three stacked rings.
	`<ellipse cx="24" cy="34" rx="15" ry="5"/><ellipse cx="24" cy="24" rx="11" ry="4"/><ellipse cx="24" cy="15" rx="7" ry="3"/><circle cx="24" cy="15" r="1.6" class="fill"/>`,
	// Tailwind: double forward chevrons.
	`<path d="M12 12l11 12-11 12"/><path d="M25 12l11 12-11 12"/>`,
];

export interface ItemSlotState {
	/** World has items on. */
	enabled: boolean;
	/** Held item kind (0 none). */
	item: number;
	/** Roll ticks left (> 0: still rolling). */
	roll: number;
	/** Item power level 1..3 (race rule; 0 hides the pips). */
	level?: number;
	device: Device;
}

export class ItemSlot {
	readonly el: HTMLDivElement;
	/** Touch: the slot was tapped. */
	onPress: () => void = () => {};

	private icons: SVGSVGElement[] = [];
	private cap: Text;
	private key: Text;
	private pips: HTMLElement;
	private level = 0;
	private shown = -1;
	private rolling = false;
	private enabled: boolean | null = null;
	private device: Device | null = null;

	constructor() {
		const svgNS = "http://www.w3.org/2000/svg";
		const box = h("div", "islot-box");
		for (let i = 1; i < ICONS.length; i++) {
			const svg = document.createElementNS(svgNS, "svg");
			svg.setAttribute("viewBox", "0 0 48 48");
			svg.setAttribute("class", `islot-ic ic${i}`);
			svg.innerHTML = ICONS[i] as string;
			box.append(svg as unknown as HTMLElement);
			this.icons[i] = svg;
		}
		const key = h("kbd", "islot-key", "E");
		const cap = h("div", "islot-cap");
		this.pips = h("div", "islot-lv", h("i"), h("i"), h("i"));
		this.el = h(
			"div",
			{ class: "islot", "aria-label": "Item", role: "button" },
			box,
			key,
			cap,
			this.pips,
		);
		this.key = new Text(key);
		this.cap = new Text(cap);
		this.el.addEventListener("pointerdown", (e) => {
			if (this.device !== "touch") return;
			e.preventDefault();
			e.stopPropagation();
			this.onPress();
		});
	}

	update(s: ItemSlotState): void {
		if (s.enabled !== this.enabled) {
			this.enabled = s.enabled;
			this.el.classList.toggle("on", s.enabled);
		}
		if (s.device !== this.device) {
			this.device = s.device;
			this.el.classList.toggle("tap", s.device === "touch");
			this.key.set(s.device === "gamepad" ? "X" : "E");
		}
		const rolling = s.item !== 0 && s.roll > 0;
		// Spin through the icons while rolling, slowing towards the end.
		const show = rolling
			? 1 + (Math.floor(s.roll / (s.roll > 18 ? 3 : 5)) % 3)
			: s.item;
		if (show !== this.shown) {
			for (let i = 1; i < this.icons.length; i++)
				this.icons[i]?.classList.toggle("on", i === show);
			this.el.dataset.item = String(show);
			this.shown = show;
		}
		if (rolling !== this.rolling) {
			this.el.classList.toggle("rolling", rolling);
			if (!rolling && s.item !== 0) this.land();
			this.rolling = rolling;
		}
		this.el.classList.toggle("ready", s.item !== 0 && !rolling);
		const level = s.item !== 0 && !rolling ? (s.level ?? 0) : 0;
		if (level !== this.level) {
			if (level > this.level && this.level > 0) this.land();
			this.level = level;
			this.pips.dataset.lv = String(level);
		}
		this.cap.set(s.item !== 0 && !rolling ? (NAMES[s.item] ?? "") : "");
	}

	private land() {
		this.el.animate(
			[
				{ transform: "scale(1.22)", filter: "brightness(1.8)" },
				{ transform: "scale(1)", filter: "brightness(1)" },
			],
			{ duration: 360, easing: "cubic-bezier(.2,.8,.2,1)" },
		);
	}
}
