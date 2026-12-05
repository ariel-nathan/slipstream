/**
 * Build-time audio: compiles src/client/audio/game.dsp (Faust) to
 * WebAssembly with @grame/faustwasm, and bundles the AudioWorklet processor
 * (src/client/audio/worklet.ts) with the DSP's control table baked in. Only
 * these two files reach the client; the Faust compiler never does.
 */
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	FaustCompiler,
	FaustMonoDspGenerator,
	instantiateFaustModuleFromFile,
	LibFaust,
} from "@grame/faustwasm/dist/esm/index.js";

export const DSP_PATH = fileURLToPath(
	new URL("../src/client/audio/game.dsp", import.meta.url),
);
const WORKLET_ENTRY = fileURLToPath(
	new URL("../src/client/audio/worklet.ts", import.meta.url),
);

export interface FaustControl {
	name: string;
	index: number;
	init: number;
	min: number;
	max: number;
}

export interface FaustBuild {
	wasm: Uint8Array;
	worklet: string;
	controls: FaustControl[];
	/** Bytes of DSP state at the start of the wasm memory. */
	size: number;
}

let compiler: FaustCompiler | null = null;

async function getCompiler(): Promise<FaustCompiler> {
	if (compiler) return compiler;
	const pkg = fileURLToPath(
		import.meta.resolve("@grame/faustwasm/dist/esm/index.js"),
	);
	const lib = join(dirname(pkg), "../../libfaust-wasm/libfaust-wasm.js");
	const module = await instantiateFaustModuleFromFile(lib);
	compiler = new FaustCompiler(new LibFaust(module));
	return compiler;
}

interface UiItem {
	type: string;
	label: string;
	index?: number;
	init?: number;
	min?: number;
	max?: number;
	items?: UiItem[];
}

function collect(items: UiItem[], out: FaustControl[]) {
	for (const it of items) {
		if (it.items) collect(it.items, out);
		else if (it.index !== undefined)
			out.push({
				name: it.label,
				index: it.index,
				init: it.init ?? 0,
				min: it.min ?? 0,
				max: it.max ?? 1,
			});
	}
}

export async function buildFaust(minify: boolean): Promise<FaustBuild> {
	const fc = await getCompiler();
	const code = await Bun.file(DSP_PATH).text();
	const dsp = await new FaustMonoDspGenerator().compile(
		fc,
		"slipstream",
		code,
		"-ftz 2",
	);
	if (!dsp?.factory) throw new Error(`Faust: ${fc.getErrorMessage()}`);
	const meta = JSON.parse(dsp.factory.json) as {
		size: number;
		outputs: number;
		ui: UiItem[];
	};
	const controls: FaustControl[] = [];
	collect(meta.ui, controls);
	const result = await Bun.build({
		entrypoints: [WORKLET_ENTRY],
		target: "browser",
		format: "esm",
		minify,
		define: {
			__FAUST__: JSON.stringify({
				size: meta.size,
				outputs: meta.outputs,
				controls,
			}),
		},
	});
	const out = result.outputs[0];
	if (!result.success || !out) {
		for (const log of result.logs) console.error(log);
		throw new Error("audio worklet bundle failed");
	}
	return {
		wasm: dsp.factory.code,
		worklet: await out.text(),
		controls,
		size: meta.size,
	};
}

let cached: { key: string; build: Promise<FaustBuild> } | null = null;

/** Dev: the latest build, recompiled when game.dsp or worklet.ts changes. */
export function devFaust(): Promise<FaustBuild> {
	const key = [DSP_PATH, WORKLET_ENTRY]
		.map((f) => statSync(f).mtimeMs)
		.join(":");
	if (cached?.key !== key) {
		const build = buildFaust(false);
		cached = { key, build };
		build.catch(() => {
			if (cached?.build === build) cached = null;
		});
	}
	return cached.build;
}
