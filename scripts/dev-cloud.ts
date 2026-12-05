// Local cloud: the Cloudflare Worker (cloud/) under `wrangler dev` on
// CLOUD_PORT (8796), plus the page's dev server (PORT, default 5173) pointed
// at it. Everything runs on this machine (workerd + Miniflare, local D1 and
// Durable Objects in cloud/.wrangler/); nothing is deployed.
//
// First run: creates cloud/.dev.vars from the example and applies the D1
// migrations locally. The Bun room server is not started (ROOM=0): in cloud
// mode private rooms live on the Worker too.
import { copyFileSync, existsSync } from "node:fs";
import type { Subprocess } from "bun";
import { wrangler } from "./wrangler.ts";

const cloudPort = process.env.CLOUD_PORT ?? "8796";
const cloudUrl = `http://127.0.0.1:${cloudPort}`;

if (!existsSync("cloud/.dev.vars")) {
	copyFileSync("cloud/.dev.vars.example", "cloud/.dev.vars");
	console.log("created cloud/.dev.vars from the example (dev secret)");
}

const migrate = wrangler([
	"d1",
	"migrations",
	"apply",
	"slipstream",
	"--local",
]);
if ((await migrate.exited) !== 0) {
	console.error("D1 migrations failed");
	process.exit(1);
}

const children: Subprocess[] = [];
children.push(wrangler(["dev", "--port", cloudPort]));
children.push(
	Bun.spawn([process.execPath, "--hot", "scripts/dev.ts"], {
		env: {
			...process.env,
			ROOM: "0",
			BUN_PUBLIC_SLIPSTREAM_CLOUD: cloudUrl,
		},
		stdio: ["ignore", "inherit", "inherit"],
	}),
);
console.log(`slipstream cloud (local) → ${cloudUrl}`);

const stop = () => {
	for (const c of children) c.kill();
	process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
// If either side dies, take the other down too.
await Promise.race(children.map((c) => c.exited));
stop();
