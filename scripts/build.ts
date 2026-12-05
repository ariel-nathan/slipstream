// Production build: static bundle in dist/.
import { mkdir, rm } from "node:fs/promises";
import { buildWorker } from "../src/server/bundle.ts";
import { buildFaust } from "./faust.ts";
import { pwaFiles } from "./pwa.ts";

await rm("./dist", { recursive: true, force: true });
await mkdir("./dist", { recursive: true });

const hashOf = (bytes: Uint8Array) =>
	new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 10);

// The solo-mode worker is bundled on its own (Bun's bundler does not follow
// `new Worker(new URL(...))`), written next to the chunks under a content
// hash, and its file name is baked into the page bundle.
const worker = await buildWorker(true);
const workerBytes = new Uint8Array(await worker.arrayBuffer());
const workerFile = `worker-${hashOf(workerBytes)}.js`;
await Bun.write(`./dist/${workerFile}`, workerBytes);

// Audio: the Faust DSP compiled to wasm plus its AudioWorklet processor,
// hashed the same way and found through a define (src/client/audio/faust.ts).
const faust = await buildFaust(true);
const workletBytes = new TextEncoder().encode(faust.worklet);
const audioFiles = {
	worklet: `audio-${hashOf(workletBytes)}.js`,
	wasm: `game-${hashOf(faust.wasm)}.wasm`,
};
await Bun.write(`./dist/${audioFiles.worklet}`, workletBytes);
await Bun.write(`./dist/${audioFiles.wasm}`, faust.wasm);

// Web app manifest and home-screen icons at fixed paths (linked at run time).
const pwa = pwaFiles();
for (const [path, f] of Object.entries(pwa))
	await Bun.write(`./dist/${path}`, f.body);

const result = await Bun.build({
	entrypoints: ["./index.html"],
	outdir: "./dist",
	minify: true,
	// Maps are written next to the chunks for debugging, but the chunks don't
	// point at them, so browsers never download them (several MB).
	sourcemap: "external",
	target: "browser",
	splitting: true,
	define: {
		__SLIPSTREAM_WORKER__: JSON.stringify(workerFile),
		__SLIPSTREAM_AUDIO__: JSON.stringify(audioFiles),
		// Online room server URL baked into the page (default: port 8787 on
		// the page's own host; ?server= overrides either at runtime).
		__SLIPSTREAM_SERVER__: JSON.stringify(process.env.SLIPSTREAM_SERVER ?? ""),
		// Cloud Worker URL (accounts, quick play, ranked): off when empty.
		// ?cloud= overrides it at runtime (src/client/cloud/api.ts).
		"process.env.BUN_PUBLIC_SLIPSTREAM_CLOUD": JSON.stringify(
			process.env.SLIPSTREAM_CLOUD ?? "",
		),
	},
});
if (!result.success) {
	for (const log of result.logs) console.error(log);
	process.exit(1);
}
const kb = (n: number) => (n / 1024).toFixed(1).padStart(8);
console.log(`${kb(workerBytes.length)} KB  dist/${workerFile}`);
console.log(`${kb(workletBytes.length)} KB  dist/${audioFiles.worklet}`);
console.log(`${kb(faust.wasm.length)} KB  dist/${audioFiles.wasm}`);
for (const [path, f] of Object.entries(pwa))
	console.log(
		`${kb(typeof f.body === "string" ? f.body.length : f.body.byteLength)} KB  dist/${path}`,
	);
for (const out of result.outputs)
	console.log(`${kb(out.size)} KB  ${out.path}`);
