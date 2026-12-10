/**
 * Dev-only frame statistics (?perf): main-thread time per frame, the time
 * between frames, draw calls and triangles, and GPU time with ?gputime
 * (WebGPU timestamp queries). A small readout in the corner, and
 * window.__slipstreamPerf for scripted measuring: reset(), then summary()
 * a few seconds later gives medians and 95th percentiles since the reset.
 */

/** What the renderer reports about its last frame (Renderer.stats). */
export interface RenderStats {
	drawCalls: number;
	triangles: number;
	/** GPU time of a recent frame in ms (NaN: not measured). */
	gpuMs: number;
}

export interface Stat {
	median: number;
	p95: number;
	max: number;
}

export interface PerfSummary {
	frames: number;
	/** Main-thread time of the frame callback (ms). */
	cpu: Stat;
	/** Time between frames (ms): the frame rate as shown. */
	interval: Stat;
	gpu: Stat;
	drawCalls: number;
	triangles: number;
}

const CAP = 4096;

export class PerfStats {
	private readonly cpu = new Float64Array(CAP);
	private readonly interval = new Float64Array(CAP);
	private readonly gpu = new Float64Array(CAP);
	private n = 0;
	private t0 = 0;
	private last = 0;
	private draws = 0;
	private tris = 0;
	private shownAt = 0;
	private rolling = true;
	private readonly el: HTMLElement | null;

	constructor(overlay: boolean) {
		this.el = overlay ? document.createElement("pre") : null;
		if (this.el) {
			this.el.style.cssText =
				"position:fixed;left:6px;bottom:6px;z-index:99;margin:0;padding:4px 6px;font:11px/1.3 monospace;color:#fff;background:#0009;pointer-events:none;white-space:pre";
			document.body.append(this.el);
		}
		(globalThis as Record<string, unknown>).__slipstreamPerf = this;
	}

	begin(now: number): void {
		if (this.last > 0 && this.n < CAP) this.interval[this.n] = now - this.last;
		this.last = now;
		this.t0 = performance.now();
	}

	end(s: RenderStats | undefined): void {
		const ms = performance.now() - this.t0;
		if (this.n < CAP) {
			this.cpu[this.n] = ms;
			this.gpu[this.n] = s?.gpuMs ?? Number.NaN;
			this.n++;
		}
		this.draws = s?.drawCalls ?? 0;
		this.tris = s?.triangles ?? 0;
		if (this.el && this.t0 - this.shownAt > 500) {
			this.shownAt = this.t0;
			const r = this.summary();
			this.el.textContent = `cpu ${r.cpu.median.toFixed(2)} ms (p95 ${r.cpu.p95.toFixed(2)})\nframe ${r.interval.median.toFixed(2)} ms\ngpu ${r.gpu.median.toFixed(2)} ms\ndraws ${this.draws}  tris ${(this.tris / 1000).toFixed(0)}k`;
			// The readout shows half-second windows until a script takes over.
			if (this.rolling) this.clear();
		}
	}

	/** Start a measurement (stops the readout's own half-second windows). */
	reset(): void {
		this.rolling = false;
		this.clear();
	}

	private clear(): void {
		this.n = 0;
		this.last = 0;
	}

	summary(): PerfSummary {
		const n = this.n;
		return {
			frames: n,
			cpu: stat(this.cpu, n),
			// The first frame after a reset has no interval.
			interval: stat(this.interval.subarray(1), Math.max(0, n - 1)),
			gpu: stat(this.gpu, n),
			drawCalls: this.draws,
			triangles: this.tris,
		};
	}
}

function stat(a: Float64Array, n: number): Stat {
	const v = Array.from(a.subarray(0, n)).filter((x) => !Number.isNaN(x));
	if (v.length === 0)
		return { median: Number.NaN, p95: Number.NaN, max: Number.NaN };
	v.sort((x, y) => x - y);
	const at = (q: number) => v[Math.min(v.length - 1, Math.floor(v.length * q))];
	return {
		median: at(0.5) as number,
		p95: at(0.95) as number,
		max: v[v.length - 1] as number,
	};
}
