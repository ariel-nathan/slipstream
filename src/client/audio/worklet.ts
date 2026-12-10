/**
 * AudioWorklet processor running the compiled Faust DSP (game.dsp). Bundled
 * on its own by scripts/faust.ts, which bakes in the DSP's control table as
 * __FAUST__. The main thread passes the compiled WebAssembly.Module in
 * processorOptions. Each control is a k-rate AudioParam, so FaustAudio can
 * schedule changes and one-shots on the context clock (works offline too).
 */

/** One DSP control (scripts/faust.ts reads them from the compiled DSP). */
export interface FaustControl {
	name: string;
	index: number;
	init: number;
	min: number;
	max: number;
}
declare const __FAUST__: {
	size: number;
	outputs: number;
	controls: FaustControl[];
};

// AudioWorkletGlobalScope (not in TypeScript's DOM lib).
declare class AudioWorkletProcessor {
	readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: unknown): void;
declare const sampleRate: number;

interface DspExports {
	memory: WebAssembly.Memory;
	init(dsp: number, sr: number): void;
	setParamValue(dsp: number, index: number, value: number): void;
	compute(dsp: number, count: number, inputs: number, outputs: number): void;
}

const BLOCK = 128;
const F = __FAUST__;

const env = {
	_acosf: Math.acos,
	_asinf: Math.asin,
	_atanf: Math.atan,
	_atan2f: Math.atan2,
	_ceilf: Math.ceil,
	_cosf: Math.cos,
	_expf: Math.exp,
	_floorf: Math.floor,
	_fmodf: (x: number, y: number) => x % y,
	_logf: Math.log,
	_log10f: Math.log10,
	_max_f: Math.max,
	_min_f: Math.min,
	_remainderf: (x: number, y: number) => x - Math.round(x / y) * y,
	_powf: Math.pow,
	_roundf: Math.round,
	_sinf: Math.sin,
	_sqrtf: Math.sqrt,
	_tanf: Math.tan,
	_tanhf: Math.tanh,
	_abs: Math.abs,
};

class FaustProcessor extends AudioWorkletProcessor {
	static get parameterDescriptors() {
		return F.controls.map((c) => ({
			name: c.name,
			defaultValue: c.init,
			minValue: c.min,
			maxValue: c.max,
			automationRate: "k-rate",
		}));
	}

	private dsp: DspExports;
	private last = new Float32Array(F.controls.length).fill(Number.NaN);
	private outs: Float32Array[] = [];
	private outPtrs: number;

	constructor(options: { processorOptions: { module: WebAssembly.Module } }) {
		super();
		const instance = new WebAssembly.Instance(options.processorOptions.module, {
			env,
		});
		this.dsp = instance.exports as unknown as DspExports;
		// Layout after the DSP struct: output pointer table, then buffers.
		this.outPtrs = F.size;
		const bufs = this.outPtrs + F.outputs * 4;
		const end = bufs + F.outputs * BLOCK * 4;
		const mem = this.dsp.memory;
		if (end > mem.buffer.byteLength)
			mem.grow(Math.ceil((end - mem.buffer.byteLength) / 65536));
		const heap32 = new Int32Array(mem.buffer);
		for (let c = 0; c < F.outputs; c++) {
			const ptr = bufs + c * BLOCK * 4;
			heap32[(this.outPtrs >> 2) + c] = ptr;
			this.outs.push(new Float32Array(mem.buffer, ptr, BLOCK));
		}
		this.dsp.init(0, sampleRate);
	}

	process(
		_inputs: Float32Array[][],
		outputs: Float32Array[][],
		parameters: Record<string, Float32Array>,
	): boolean {
		const { controls } = F;
		for (let i = 0; i < controls.length; i++) {
			const c = controls[i] as FaustControl;
			const v = (parameters[c.name] as Float32Array)[0] as number;
			if (v !== this.last[i]) {
				this.last[i] = v;
				this.dsp.setParamValue(0, c.index, v);
			}
		}
		this.dsp.compute(0, BLOCK, 0, this.outPtrs);
		const out = outputs[0];
		if (out)
			for (let c = 0; c < out.length; c++)
				(out[c] as Float32Array).set(
					this.outs[Math.min(c, F.outputs - 1)] as Float32Array,
				);
		return true;
	}
}

registerProcessor("slipstream-faust", FaustProcessor);
