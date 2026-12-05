// Dev server: Bun bundles index.html (and its TS) on the fly with HMR.
// The solo-mode worker is bundled separately and served at /worker.js
// (see src/server/bundle.ts for why). The audio worklet and its Faust DSP
// are compiled on demand at /audio/* and rebuilt when game.dsp changes
// (reload the page to hear an edit).
//
// The online room server (scripts/server.ts) runs alongside on ROOM_PORT
// (default 8787, where the page looks for it), so Online works out of the
// box. ROOM=0 skips it; a different ROOM_PORT needs ?server=localhost:PORT.
import type { Subprocess } from "bun";
import index from "../index.html";
import { buildWorker } from "../src/server/bundle.ts";
import { devFaust } from "./faust.ts";
import { pwaFiles } from "./pwa.ts";

// Started once: --hot re-runs this module on every edit.
const g = globalThis as { roomServer?: Subprocess };
if (process.env.ROOM !== "0" && !g.roomServer) {
	const room = Bun.spawn([process.execPath, "scripts/server.ts"], {
		env: { ...process.env, PORT: process.env.ROOM_PORT ?? "8787" },
		stdio: ["ignore", "inherit", "inherit"],
	});
	g.roomServer = room;
	process.on("exit", () => room.kill());
	process.on("SIGINT", () => process.exit(0));
}

const noStore = (type: string) => ({
	"content-type": type,
	"cache-control": "no-store",
});

async function audio(kind: "worklet" | "wasm"): Promise<Response> {
	try {
		const b = await devFaust();
		return kind === "wasm"
			? new Response(b.wasm as Uint8Array<ArrayBuffer>, {
					headers: noStore("application/wasm"),
				})
			: new Response(b.worklet, {
					headers: noStore("text/javascript; charset=utf-8"),
				});
	} catch (e) {
		console.error(e);
		return new Response(String(e), { status: 500 });
	}
}

const server = Bun.serve({
	port: Number(process.env.PORT ?? 5173),
	development: { hmr: true, console: true },
	routes: {
		"/": index,
		"/audio/worklet.js": () => audio("worklet"),
		"/audio/game.wasm": () => audio("wasm"),
		// Web app manifest and icons (generated; see scripts/pwa.ts).
		...Object.fromEntries(
			Object.entries(pwaFiles()).map(([path, f]) => [
				`/${path}`,
				() => new Response(f.body, { headers: noStore(f.type) }),
			]),
		),
		"/worker.js": async () => {
			try {
				return new Response(await buildWorker(false), {
					headers: noStore("text/javascript; charset=utf-8"),
				});
			} catch (e) {
				return new Response(String(e), { status: 500 });
			}
		},
	},
});

console.log(`slipstream dev → ${server.url}`);
