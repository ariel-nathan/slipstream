// Dev server: Bun bundles index.html (and its TS) on the fly with HMR.
import index from "../index.html";

const server = Bun.serve({
	port: Number(process.env.PORT ?? 5173),
	development: { hmr: true, console: true },
	routes: { "/": index },
});

console.log(`slipstream dev → ${server.url}`);
