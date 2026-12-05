/**
 * Top-down minimap. The track is drawn once into an offscreen canvas; each
 * frame only blits it and draws the kart dots.
 */
import type { KartView, Track } from "../../sim/index.ts";

export function kartColor(id: number): string {
	return `hsl(${Math.round(((id * 5) % 12) * 30)} 85% 60%)`;
}

export class Minimap {
	readonly el: HTMLCanvasElement;
	private ctx: CanvasRenderingContext2D;
	private base: HTMLCanvasElement;
	private size = 0;
	private dpr = 1;
	private scale = 1;
	private ox = 0;
	private oz = 0;
	private track: Track | null = null;
	private colors: string[] = [];
	/** CSS size, tracked by ResizeObserver so draw() never forces layout. */
	private css = 0;

	constructor() {
		this.el = document.createElement("canvas");
		this.el.className = "minimap";
		this.ctx = this.el.getContext("2d") as CanvasRenderingContext2D;
		this.base = document.createElement("canvas");
		for (let i = 0; i < 12; i++) this.colors.push(kartColor(i));
		new ResizeObserver((entries) => {
			const r = entries[0]?.contentRect;
			if (r) this.css = Math.round(r.width);
		}).observe(this.el);
	}

	setTrack(track: Track): void {
		this.track = track;
		this.size = 0;
	}

	private build(cssSize: number): void {
		const t = this.track;
		if (!t) return;
		this.dpr = Math.min(2, devicePixelRatio || 1);
		const px = Math.round(cssSize * this.dpr);
		this.size = cssSize;
		this.el.width = this.base.width = px;
		this.el.height = this.base.height = px;

		let minX = Infinity;
		let maxX = -Infinity;
		let minZ = Infinity;
		let maxZ = -Infinity;
		for (let i = 0; i < t.count; i++) {
			const x = t.position[i * 3] as number;
			const z = t.position[i * 3 + 2] as number;
			if (x < minX) minX = x;
			if (x > maxX) maxX = x;
			if (z < minZ) minZ = z;
			if (z > maxZ) maxZ = z;
		}
		const pad = 0.12 * px;
		this.scale = (px - pad * 2) / Math.max(maxX - minX, maxZ - minZ, 1);
		this.ox = px / 2 - ((minX + maxX) / 2) * this.scale;
		this.oz = px / 2 - ((minZ + maxZ) / 2) * this.scale;

		const g = this.base.getContext("2d") as CanvasRenderingContext2D;
		g.clearRect(0, 0, px, px);
		g.lineJoin = "round";
		g.lineCap = "round";
		const path = new Path2D();
		const step = Math.max(1, Math.floor(t.count / 400));
		for (let i = 0; i <= t.count; i += step) {
			const j = i % t.count;
			const x = (t.position[j * 3] as number) * this.scale + this.ox;
			const y = (t.position[j * 3 + 2] as number) * this.scale + this.oz;
			if (i === 0) path.moveTo(x, y);
			else path.lineTo(x, y);
		}
		path.closePath();
		g.strokeStyle = "rgba(6, 9, 20, 0.55)";
		g.lineWidth = 9 * this.dpr;
		g.stroke(path);
		g.strokeStyle = "rgba(255, 255, 255, 0.82)";
		g.lineWidth = 4 * this.dpr;
		g.stroke(path);

		// Start/finish tick across the road.
		const s0 = Math.round((t.gates[0] ?? 0) / t.spacing) % t.count;
		const sx = (t.position[s0 * 3] as number) * this.scale + this.ox;
		const sy = (t.position[s0 * 3 + 2] as number) * this.scale + this.oz;
		const rx = t.right[s0 * 3] as number;
		const rz = t.right[s0 * 3 + 2] as number;
		const len = 7 * this.dpr;
		g.strokeStyle = "#ffffff";
		g.lineWidth = 2.5 * this.dpr;
		g.beginPath();
		g.moveTo(sx - rx * len, sy - rz * len);
		g.lineTo(sx + rx * len, sy + rz * len);
		g.stroke();
	}

	draw(karts: readonly KartView[], local: number): void {
		const css = this.css;
		if (!this.track || css === 0) return;
		if (css !== this.size) this.build(css);
		const c = this.ctx;
		const d = this.dpr;
		c.clearRect(0, 0, this.el.width, this.el.height);
		c.drawImage(this.base, 0, 0);
		for (let pass = 0; pass < 2; pass++) {
			for (let i = 0; i < karts.length; i++) {
				const isLocal = i === local;
				if ((pass === 1) !== isLocal) continue;
				const k = karts[i] as KartView;
				const x = k.x * this.scale + this.ox;
				const y = k.z * this.scale + this.oz;
				c.beginPath();
				c.arc(x, y, (isLocal ? 5 : 3.3) * d, 0, Math.PI * 2);
				c.fillStyle = isLocal ? "#ffffff" : (this.colors[k.id % 12] as string);
				c.fill();
				c.lineWidth = (isLocal ? 2.5 : 1.2) * d;
				c.strokeStyle = isLocal ? "#11d8ff" : "rgba(6, 9, 20, 0.8)";
				c.stroke();
			}
		}
	}
}
