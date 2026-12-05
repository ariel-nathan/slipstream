// Production build: static bundle in dist/.
import { mkdir, rm } from "node:fs/promises";
import { buildWorker } from "../src/server/bundle.ts";

await rm("./dist", { recursive: true, force: true });
await mkdir("./dist", { recursive: true });

// The solo-mode worker is bundled on its own (Bun's bundler does not follow
// `new Worker(new URL(...))`), written next to the chunks under a content
// hash, and its file name is baked into the page bundle.
const worker = await buildWorker(true);
const workerBytes = new Uint8Array(await worker.arrayBuffer());
const hash = new Bun.CryptoHasher("sha256")
	.update(workerBytes)
	.digest("hex")
	.slice(0, 10);
const workerFile = `worker-${hash}.js`;
await Bun.write(`./dist/${workerFile}`, workerBytes);

const result = await Bun.build({
	entrypoints: ["./index.html"],
	outdir: "./dist",
	minify: true,
	sourcemap: "linked",
	target: "browser",
	splitting: true,
	define: { __SLIPSTREAM_WORKER__: JSON.stringify(workerFile) },
});
if (!result.success) {
	for (const log of result.logs) console.error(log);
	process.exit(1);
}
console.log(
	`${(workerBytes.length / 1024).toFixed(1).padStart(8)} KB  dist/${workerFile}`,
);
for (const out of result.outputs)
	console.log(`${(out.size / 1024).toFixed(1).padStart(8)} KB  ${out.path}`);
