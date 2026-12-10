/**
 * Bundles the solo-mode worker (src/server/worker.ts) as one self-contained
 * ES module. Bun's HTML bundler does not follow
 * `new Worker(new URL("./x.ts", import.meta.url))`, so the dev server serves
 * this at /worker.js and the production build emits it next to the chunks.
 * The page finds it via src/net/session.ts workerUrl().
 */
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./worker.ts", import.meta.url));

export function buildWorker(minify: boolean): Promise<Blob> {
	return bundleOne(entry, "worker", {
		minify,
		sourcemap: minify ? "none" : "inline",
	});
}

/**
 * Bundles `entryPath` alone as a browser ES module (also used for the audio
 * worklet, scripts/faust.ts). Logs and throws if the build fails.
 */
export async function bundleOne(
	entryPath: string,
	what: string,
	opts: Pick<Bun.BuildConfig, "minify" | "sourcemap" | "define">,
): Promise<Blob> {
	const result = await Bun.build({
		entrypoints: [entryPath],
		target: "browser",
		format: "esm",
		...opts,
	});
	const out = result.outputs[0];
	if (!result.success || !out) {
		for (const log of result.logs) console.error(log);
		throw new Error(`${what} bundle failed`);
	}
	return out;
}
