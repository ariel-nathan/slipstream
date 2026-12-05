export {};

// Production build: static bundle in dist/.
const result = await Bun.build({
	entrypoints: ["./index.html"],
	outdir: "./dist",
	minify: true,
	sourcemap: "linked",
	target: "browser",
	splitting: true,
});
if (!result.success) {
	for (const log of result.logs) console.error(log);
	process.exit(1);
}
for (const out of result.outputs)
	console.log(`${(out.size / 1024).toFixed(1).padStart(8)} KB  ${out.path}`);
