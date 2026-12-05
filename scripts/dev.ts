// Dev server: Bun bundles index.html (and its TS) on the fly with HMR.
// The solo-mode worker is bundled separately and served at /worker.js
// (see src/server/bundle.ts for why).
import index from "../index.html";
import { buildWorker } from "../src/server/bundle.ts";

const server = Bun.serve({
	port: Number(process.env.PORT ?? 5173),
	development: { hmr: true, console: true },
	routes: {
		"/": index,
		"/worker.js": async () => {
			try {
				return new Response(await buildWorker(false), {
					headers: {
						"content-type": "text/javascript; charset=utf-8",
						"cache-control": "no-store",
					},
				});
			} catch (e) {
				return new Response(String(e), { status: 500 });
			}
		},
	},
});

console.log(`slipstream dev → ${server.url}`);
