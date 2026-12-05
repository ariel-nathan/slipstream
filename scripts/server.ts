// Online server: `bun scripts/server.ts` (PORT, default 8787). Hosts rooms at
// ws://host:PORT/ws?room=CODE, WebTransport at https://host:PORT/wt (UDP,
// self-signed cert in .certs/, WT=0 to disable) and serves dist/ if built.
import { startServer } from "../src/server/main.ts";

const { server, webtransport } = startServer({
	port: Number(process.env.PORT ?? 8787),
	webtransport: process.env.WT !== "0",
});
console.log(`slipstream server → ${server.url}  (rooms at /ws?room=CODE)`);
const wt = await webtransport;
if (wt) console.log(`webtransport → https://localhost:${wt.port}${wt.path}`);
