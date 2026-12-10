// Runs the project's wrangler in cloud/ with everything that would phone home
// turned off (telemetry, the npm update check banner, Miniflare's cf.json
// fetch), so local cloud work stays on this machine:
//   bun scripts/wrangler.ts d1 migrations apply slipstream --local
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Subprocess } from "bun";

const QUIET_ENV = {
	WRANGLER_SEND_METRICS: "false",
	DO_NOT_TRACK: "1",
	WRANGLER_HIDE_BANNER: "true",
	CLOUDFLARE_CF_FETCH_ENABLED: "false",
};

const root = resolve(import.meta.dir, "..");
const bin = resolve(root, "node_modules/wrangler/bin/wrangler.js");

/**
 * Start wrangler with `args` in `dir` of the repo (inherits stdio). The
 * default, cloud/, is the backend, which needs its local secrets file.
 */
export function wrangler(
	args: string[],
	env: Record<string, string> = {},
	dir = "cloud",
): Subprocess {
	if (!existsSync(bin)) throw new Error("wrangler missing: run `bun install`");
	if (dir === "cloud" && !existsSync(resolve(root, "cloud/.dev.vars")))
		console.warn(
			"cloud/.dev.vars is missing: copy cloud/.dev.vars.example (SESSION_SECRET)",
		);
	// wrangler is a Node program; Bun runs it fine but node is the supported host.
	const node = Bun.which("node") ?? process.execPath;
	return Bun.spawn([node, bin, ...args], {
		cwd: resolve(root, dir),
		env: { ...process.env, ...QUIET_ENV, ...env },
		stdio: ["inherit", "inherit", "inherit"],
	});
}

if (import.meta.main) {
	const p = wrangler(process.argv.slice(2));
	process.exit(await p.exited);
}
