// Runs the project's wrangler in cloud/ with everything that would phone home
// turned off (telemetry, the npm update check banner, Miniflare's cf.json
// fetch), so local cloud work stays on this machine:
//   bun scripts/wrangler.ts d1 migrations apply slipstream --local
import { existsSync } from "node:fs";
import type { Subprocess } from "bun";

export const QUIET_ENV = {
	WRANGLER_SEND_METRICS: "false",
	DO_NOT_TRACK: "1",
	WRANGLER_HIDE_BANNER: "true",
	CLOUDFLARE_CF_FETCH_ENABLED: "false",
};

const bin = "node_modules/wrangler/bin/wrangler.js";

/** Start wrangler with `args` in cloud/ (inherits stdio). */
export function wrangler(
	args: string[],
	env: Record<string, string> = {},
): Subprocess {
	if (!existsSync(bin)) throw new Error("wrangler missing: run `bun install`");
	if (!existsSync("cloud/.dev.vars"))
		console.warn(
			"cloud/.dev.vars is missing: copy cloud/.dev.vars.example (SESSION_SECRET)",
		);
	// wrangler is a Node program; Bun runs it fine but node is the supported host.
	const node = Bun.which("node") ?? process.execPath;
	return Bun.spawn([node, `../${bin}`, ...args], {
		cwd: "cloud",
		env: { ...process.env, ...QUIET_ENV, ...env },
		stdio: ["inherit", "inherit", "inherit"],
	});
}

if (import.meta.main) {
	const p = wrangler(process.argv.slice(2));
	process.exit(await p.exited);
}
