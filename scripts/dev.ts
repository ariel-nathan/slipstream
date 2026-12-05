// Dev server: Bun bundles index.html (and its TS) on the fly with HMR.
// The solo-mode worker is bundled separately and served at /worker.js
// (see src/server/bundle.ts for why). The audio worklet and its Faust DSP
// are compiled on demand at /audio/* and rebuilt when game.dsp changes
// (reload the page to hear an edit).
import index from "../index.html";
import { buildWorker } from "../src/server/bundle.ts";
import { devFaust } from "./faust.ts";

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
