// The single-player site on Cloudflare (site/wrangler.jsonc):
//   bun scripts/site.ts preview   build, then serve it locally (wrangler dev)
//   bun scripts/site.ts deploy    build, then publish it (needs `wrangler login`)
// The build is the solo edition (SLIPSTREAM_SOLO=1): online is coming soon.
import { resolve } from "node:path";
import type { Subprocess } from "bun";
import { wrangler } from "./wrangler.ts";

const mode = process.argv[2];
if (mode !== "preview" && mode !== "deploy") {
	console.error("usage: bun scripts/site.ts preview|deploy");
	process.exit(1);
}

const root = resolve(import.meta.dir, "..");
/** Waits for `p`; if it fails, this script ends with its exit code. */
const done = async (p: Subprocess) => {
	const code = await p.exited;
	if (code !== 0) process.exit(code);
};

await done(
	Bun.spawn([process.execPath, "scripts/build.ts"], {
		cwd: root,
		env: { ...process.env, SLIPSTREAM_SOLO: "1" },
		stdio: ["inherit", "inherit", "inherit"],
	}),
);

const dist = resolve(root, "dist");
// Hashed files never change: cache them for a year. index.html keeps
// Cloudflare's default (revalidated every load), so a deploy shows at once.
const immutable = "  Cache-Control: public, max-age=31536000, immutable";
await Bun.write(
	resolve(dist, "_headers"),
	["/chunk-*", "/worker-*", "/audio-*", "/game-*"]
		.map((p) => `${p}\n${immutable}\n`)
		.join(""),
);
// Source maps stay local (several MB each; the chunks don't point at them).
await Bun.write(resolve(dist, ".assetsignore"), "*.map\n");

await done(
	wrangler(
		[mode === "deploy" ? "deploy" : "dev", "--config", "site/wrangler.jsonc"],
		{},
		".",
	),
);
