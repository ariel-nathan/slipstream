/**
 * On-screen touch controls: a steering zone (finger-follow stick or
 * left/right halves), plus drift, brake and pause buttons. Uses pointer
 * events so it also works with a stylus or touch-emulating devtools.
 */
import type { TouchSize, TouchSteer } from "../ui/settings.ts";

export interface TouchState {
	/** -1..1 */
	steer: number;
	/** Halves mode: digital direction to ramp toward. */
	digital: number;
	drift: boolean;
	brake: boolean;
	active: boolean;
}

const STICK_RANGE = 64;
const TOUCH_SCALE: Record<TouchSize, number> = { s: 0.85, m: 1, l: 1.2 };

export class TouchControls {
	readonly el: HTMLDivElement;
	readonly state: TouchState = {
		steer: 0,
		digital: 0,
		drift: false,
		brake: false,
		active: false,
	};
	mode: TouchSteer = "follow";
	onPause: () => void = () => {};

	private stick: HTMLDivElement;
	private knob: HTMLDivElement;
	private steerPointers = new Map<number, { originX: number; x: number }>();
	private driftPointers = new Set<number>();
	private brakePointers = new Set<number>();

	constructor(parent: HTMLElement) {
		this.el = document.createElement("div");
		this.el.className = "touch";
		this.el.innerHTML = `
			<div class="touch-stick"><div class="touch-knob"></div></div>
			<div class="touch-halves"><span>‹</span><span>›</span></div>
			<button class="touch-btn touch-brake" aria-label="Brake" tabindex="-1">Brake</button>
			<button class="touch-btn touch-drift" aria-label="Drift" tabindex="-1">Drift</button>
			<button class="touch-pause" aria-label="Pause" tabindex="-1"><i></i><i></i></button>`;
		parent.append(this.el);
		this.stick = this.el.querySelector(".touch-stick") as HTMLDivElement;
		this.knob = this.el.querySelector(".touch-knob") as HTMLDivElement;
		const drift = this.el.querySelector(".touch-drift") as HTMLElement;
		const brake = this.el.querySelector(".touch-brake") as HTMLElement;
		const pause = this.el.querySelector(".touch-pause") as HTMLElement;

		this.holdButton(drift, this.driftPointers);
		this.holdButton(brake, this.brakePointers);
		pause.addEventListener("pointerdown", (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.onPause();
		});

		this.el.addEventListener("pointerdown", (e) => {
			if (e.target !== this.el && !this.isZone(e.target)) return;
			e.preventDefault();
			// Follow mode steers with the first finger only: another one that
			// misses Drift / Brake must not take the stick over (steer snaps).
			if (this.mode === "follow" && this.steerPointers.size > 0) return;
			this.el.setPointerCapture(e.pointerId);
			this.steerPointers.set(e.pointerId, { originX: e.clientX, x: e.clientX });
			if (this.mode === "follow") {
				this.stick.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`;
				this.stick.classList.add("on");
			}
			this.recompute();
		});
		this.el.addEventListener("pointermove", (e) => {
			const p = this.steerPointers.get(e.pointerId);
			if (!p) return;
			p.x = e.clientX;
			// Drag the origin along so reversing direction is instant.
			const dx = p.x - p.originX;
			if (dx > STICK_RANGE) p.originX = p.x - STICK_RANGE;
			else if (dx < -STICK_RANGE) p.originX = p.x + STICK_RANGE;
			this.recompute();
		});
		const end = (e: PointerEvent) => {
			if (!this.steerPointers.delete(e.pointerId)) return;
			if (this.steerPointers.size === 0) this.stick.classList.remove("on");
			this.recompute();
		};
		this.el.addEventListener("pointerup", end);
		this.el.addEventListener("pointercancel", end);
		this.el.addEventListener("lostpointercapture", end);
	}

	private isZone(t: EventTarget | null): boolean {
		return (
			t instanceof HTMLElement &&
			(t.classList.contains("touch-halves") ||
				t.parentElement?.classList.contains("touch-halves") === true)
		);
	}

	private holdButton(btn: HTMLElement, set: Set<number>) {
		btn.addEventListener("pointerdown", (e) => {
			e.preventDefault();
			e.stopPropagation();
			btn.setPointerCapture(e.pointerId);
			set.add(e.pointerId);
			btn.classList.add("down");
			this.recompute();
		});
		const up = (e: PointerEvent) => {
			set.delete(e.pointerId);
			if (set.size === 0) btn.classList.remove("down");
			this.recompute();
		};
		btn.addEventListener("pointerup", up);
		btn.addEventListener("pointercancel", up);
		btn.addEventListener("lostpointercapture", up);
	}

	private recompute() {
		const s = this.state;
		s.drift = this.driftPointers.size > 0;
		s.brake = this.brakePointers.size > 0;
		s.steer = 0;
		s.digital = 0;
		let left = false;
		let right = false;
		for (const p of this.steerPointers.values()) {
			if (this.mode === "follow") {
				const v = (p.x - p.originX) / STICK_RANGE;
				const dz = 0.08;
				const m = Math.max(0, (Math.abs(v) - dz) / (1 - dz));
				s.steer = Math.sign(v) * Math.min(1, m);
				this.knob.style.transform = `translateX(${Math.max(-1, Math.min(1, v)) * 30}px)`;
			} else if (p.x < innerWidth / 2) left = true;
			else right = true;
		}
		if (this.mode === "halves") s.digital = (right ? 1 : 0) - (left ? 1 : 0);
		s.active = this.steerPointers.size > 0 || s.drift || s.brake;
	}

	/**
	 * Button size, opacity and side. Set on the page root: the HUD's item
	 * slot (a touch button too) and speed gauge move with them.
	 */
	setLayout(size: TouchSize, opacity: number, left: boolean) {
		const root = document.documentElement;
		root.style.setProperty("--touch-scale", String(TOUCH_SCALE[size]));
		root.style.setProperty("--touch-alpha", String(opacity));
		root.dataset.hand = left ? "left" : "right";
	}

	setMode(mode: TouchSteer) {
		this.mode = mode;
		this.el.dataset.mode = mode;
		this.clear();
	}

	setVisible(on: boolean) {
		this.el.classList.toggle("on", on);
		if (!on) this.clear();
	}

	clear() {
		this.steerPointers.clear();
		this.driftPointers.clear();
		this.brakePointers.clear();
		this.stick.classList.remove("on");
		for (const b of this.el.querySelectorAll(".down"))
			b.classList.remove("down");
		this.recompute();
	}
}
