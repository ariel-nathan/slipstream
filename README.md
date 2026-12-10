# slipstream

An original kart racer for the browser. Toon world, seeded tracks, 12 karts and drift boosts. Built with WebGPU and Bun.

```sh
bun install
bun dev          # http://localhost:5173 (and the online room server on :8787)
```

Press **Race**. Every track is a seed: `?t=1234` shares one, and `?t=sky-42` or `?t=city-7` picks a skyway or city track (docs/map-concepts.md). **Today's track** (or `?t=daily`) is the same for everyone on a given UTC day.

## Track editor

**Create** (title) starts a new track; **Remix** (title, pause, results) opens the current one. The editor works on the real 3D track: the camera orbits, pans and zooms over the road and scenery (**Top view** for a plan, **Frame** to see it all).

- **Shape.** Corners are balls on stems. Drag one to move it: edges snap to 15° steps, or else to a 5 m grid (**Snap**, or G; hold Alt to flip it for one drag). Pick a corner to shape it on the road: the arrow (or Shift-drag) raises it, the violet grips at the road edges set its width, the pink grip its roominess and the amber grip its banking. The sliders do the same. A **+** between corners, a double-click on the road or N adds a corner; Delete removes one.
- **Features.** Click or tap the road to place the chosen feature (pad, mud, oil, sweeper, planter, tram, ramp), drag its pin along the road, Delete to remove it. **Place automatically** hands them back to the generator.
- **Start from** a quick shape, or **Sketch** the loop in one stroke on the plan.
- Problems glow red on the road itself (the list in the panel flies to each one). Undo and redo (Ctrl+Z, Ctrl+Shift+Z / Ctrl+Y) cover every change. The meter shows the length and a bot's lap time.
- **Test drive** races the track at once. **Back to editor** (pause or results) returns with the history intact. **Copy link** shares it as `?c=…`.
- Mouse: left-drag on empty ground orbits (pans in top view), right or middle drag pans, the wheel zooms about the cursor; Q/E turn, T top view, F frame. Touch: one finger orbits, two pinch, pan and twist. Gamepad: right stick orbits, triggers zoom, the shoulders pick corners, the d-pad / left stick moves the picked one, X undoes and Y toggles the top view.

The road rebuilds on every change through the same `buildSpec` the race uses (a few ms), so a soft ghost of the new road follows a drag at once; the world around it (terrain, scenery) catches up when the pointer rests.

## Online

Press **Online**, then **Create room**. You get a short invite code (`?room=K7QX2M` in the address bar) and land in the room's **lobby**, with bots racing a preview of the track behind it. **Copy link** (lobby or pause menu) shares the invite; opening it joins straight away. Friends can also type the code under **Join**.

- The lobby lists everyone with their colour, ping, ready state and the **Host** (whoever made the room; if they leave, whoever has been there longest).
- The host sets up the next race: track (new random track, or today's track), laps, items, and how many bots fill the grid (Off, 3, 7 or Fill). Everyone else sees the changes live, and a change asks the others to ready up again.
- Press **Ready**. When everyone is ready the lobby counts down 3 seconds (un-ready to cancel) and the race starts. The host can **Start now**; alone in the room, **Start race** goes at once (not in ranked rooms, which wait for the other drivers). **Watch** sits the next race out.
- After the results everyone goes back to the lobby, with ready states reset; **Watch replay** there replays the race. Joining mid-race means spectating until the lobby. The host can end a race early from the pause menu (**End race**).
- Up to 12 players per room. Bots take over for anyone who leaves mid-race.

To try it locally, run `bun dev` and open two browser tabs: create a room in one, paste the link into the other, and press Ready in both. `bun dev` starts the room server for you; to run it on its own use `bun scripts/server.ts` (and `ROOM=0 bun dev`).

The page looks for the room server on port 8787 of its own host. Point it elsewhere with `?server=host:port` (or `ws://host:port/ws` to force WebSocket), or bake a default into a build with `SLIPSTREAM_SERVER=https://example.com bun run build`.

## Cloud (local)

Accounts, **Quick play**, **Ranked** and a public room browser run on Cloudflare (a Worker with Durable Objects and D1, in `cloud/`). For now everything runs on your machine under `wrangler dev`: nothing is deployed and no Cloudflare login is needed.

```sh
bun install
bun run dev:cloud   # page on http://localhost:5173, cloud Worker on http://127.0.0.1:8796
```

The first run copies `cloud/.dev.vars.example` to `cloud/.dev.vars` (the dev secret that signs sessions; gitignored) and applies the D1 migrations locally. Local D1 and Durable Object data live in `cloud/.wrangler/` (gitignored; delete it to start over). `PORT` and `CLOUD_PORT` change the ports. The page is pointed at the Worker through `BUN_PUBLIC_SLIPSTREAM_CLOUD` (set by `dev:cloud`), and a build bakes one in with `SLIPSTREAM_CLOUD=https://… bun run build`. A page served from localhost (or 127.0.0.1, [::1], \*.localhost) also takes `?cloud=host:port`; elsewhere that parameter is ignored, so a link can't send your account to another server. Without a cloud URL the game is unchanged: plain `bun dev` keeps private rooms on the Bun room server, without accounts.

- **Accounts are guest-first.** The first visit quietly makes a guest account; its id and secret stay in `localStorage`, filed under the cloud's address. The secret is single-use: signing in with it hands back a new one and signs out every other session of the account. The profile chip (top right, and on the Online panel) opens your profile: name, rating and tier, stats and recent races. **Secure with a passkey** adds a passkey (works on localhost), and **Sign in with a passkey** signs another device or browser into the same account.
- **Quick play** puts you in the lobby of an open public casual room (bots fill the grid), or makes one. **Browse rooms** lists them. Private rooms (create / join by code) work as before, hosted by the Worker.
- **Ranked** searches for other drivers near your rating. A match starts once enough are searching (2 locally, `RANKED_MIN_PLAYERS` in `cloud/wrangler.jsonc`; 4 is the intended production value). Ranked rooms have no bots and locked settings; everyone readies up (the race starts anyway after 30 s), and the room closes after its one race. Results come from the server's simulation, and ratings use OpenSkill (Plackett-Luce). Leaving mid-race, or never turning up, scores last; a dropped player can rejoin the room (watching, once the race is on). You can't search again while your ranked race is running. Five placement races come before a tier.
- **Strict ranked** (`RANKED_STRICT` in `cloud/wrangler.jsonc`, off locally; **turn it on for production**): ranked needs an account secured with a passkey, and a match never puts two accounts from the same address (IPv4, or IPv6 /64) together, so throwaway guests can't feed one account rating.
- **Stats:** every race counts under Races; wins and podiums need at least two humans in the race, and a podium needs a field (top three, never last).
- **Limits:** guest accounts per address (IPv6 by /64) per hour (`GUESTS_PER_HOUR`), a few quick plays per account per 10 s, and room lookups and room connections per address per minute (the `ROOM_LIMITER` rate limit), so invite codes (6 characters for new rooms; old 4-character ones still work) can't be enumerated.
- **Two players on one machine:** open two tabs, and add `?account=2` to the second so it uses its own account (both tabs otherwise share the browser's storage).

| Command                          | What it does                                                      |
| -------------------------------- | ----------------------------------------------------------------- |
| `bun run dev:cloud`              | Local cloud Worker plus the page's dev server, wired together     |
| `bun run cloud:migrate`          | Apply `cloud/migrations` to the local D1 database                 |
| `bun scripts/wrangler.ts <args>` | Any wrangler command in `cloud/`, telemetry and update checks off |
| `bun run cloud:typecheck`        | Type-check the Worker (Workers types, separate from the page)     |

## Controls

|                                      | Keyboard      | Mouse (optional) | Gamepad            | Touch                   |
| ------------------------------------ | ------------- | ---------------- | ------------------ | ----------------------- |
| Steer                                | ← → / A D     | Move sideways    | Left stick / D-pad | Finger-follow or halves |
| Accelerate                           | ↑ / W         | Left button      | RT / A             | Automatic               |
| Brake / reverse                      | ↓ / S         | —                | LT / B             | Brake button            |
| Drift (hold, release to boost)       | Space / Shift | Right button     | RB / LB            | Drift button            |
| Use item (hold ↓ / LT to aim behind) | E             | —                | X                  | Tap the item slot       |
| Reset to track                       | R             | —                | Y                  | —                       |
| Pause                                | Esc / P       | —                | Start / View       | Pause button            |

Rebind keys and buttons in Settings → Controls (Esc and Start always pause; steering stays on arrows / A D and stick / d-pad). Button glyphs match your pad (Xbox, PlayStation, Switch Pro), and gamepads rumble on drift tiers, boosts, hard bumps, the start and the finish (Settings → Vibration; independent of calm mode, since it isn't visual).

**Keyboard steering** (Settings → Controls) is **Smooth** by default: taps make small corrections, a hold reaches full lock in about 0.23 s, and at speed the keys steer up to 65% (full lock again while drifting, to tighten the arc). **Classic** is the original linear ramp. Both apply to the d-pad too.

**Mouse steering** (Settings → Controls, off by default): click the race to lock the pointer, then move sideways to turn a wheel that stays where you leave it; the bar at the bottom shows where it is. Left button accelerates, right button holds drift, middle button recentres (it also recentres after a reset). The keyboard keeps working alongside for brake, items, reset and pause. Esc releases the mouse and pauses. Sensitivity has its own slider.

**Garage** (on the title) styles your kart and driver: body shape, primary and accent paint, wheels, decal, race number, driver build, helmet style and paint, visor, and boost trail tint, with a live turntable (drag, or the shoulder buttons, to spin it) and **Randomise** (X / Square). It is looks only: every body drives and collides the same. Your choice is saved in this browser (`slipstream.looks.v1`) and sent when you join a room, so everyone, spectators included, sees it, and so do replays. Bots get their own looks from the track seed and avoid paints a player is using.

Drift through corners to charge cyan → amber → magenta boosts. Drive through the floating pods for an item: a **Gust** (a ball of air that bowls over the kart it hits), an **Eddy** (a whirl left on the road) or a **Tailwind** (a short, strong boost). Settings → Items turns them off for pure racing.

**Watch replay** on the results screen replays the last race with broadcast cameras: trackside poles and low cameras, the odd chase or helicopter shot, following the leader, the closest battle, or you when you're near it. Keys: Space / K play–pause, ← → (J L) skip 10 s, 1 / 2 / 4 speed, F switches between Director and Follow me, Home / End, Esc back to results. On a pad: A presses the focused button (play/pause to start with), LB / RB (or d-pad left/right) skip, X speed, Y camera, B back. On touch, use the bar.

## Mobile

Phones and tablets (iOS Safari, Android Chrome) play in landscape. Pressing Race on Android goes fullscreen and locks to landscape. iOS has no such API, so add the game to the Home Screen (Share → Add to Home Screen) for a full-screen app. In portrait during a race, a "turn your phone sideways" prompt appears and the race pauses until you do.

- **Graphics** (Settings → Display): **Auto** (default), Low, Medium or High.
  - Auto starts phones on Medium or Low, depending on WebGPU, cores and memory. It lowers the resolution (down to 60%) to hold 50+ fps, and steps down a tier between races if that's not enough. The line under the setting shows what it's doing.
  - High is the desktop look.
  - If the title screen crawls, Auto drops to Low; a manual setting offers a "Use Low" button instead.
- **Touch** (Settings → Touch): steering mode, button size (S/M/L), opacity, and a left-handed layout that mirrors Drift and Brake.
- Switching away from the tab pauses the race and the audio. Phones buzz on drift tiers, boosts and bumps when Vibration is on (Android only; iOS Safari has no vibration API).
- **Renderer:** three.js picks WebGPU when the browser offers it and otherwise falls back to WebGL 2 (older iOS, Firefox Android) with the same shaders and look. Phones on WebGL start Auto on Low. A software renderer forces Low. `?webgl` forces the fallback for testing.

## Scripts

| Command                          | What it does                                                             |
| -------------------------------- | ------------------------------------------------------------------------ |
| `bun dev`                        | Dev server with hot reload, plus the online room server (`ROOM=0` skips) |
| `bun run build`                  | Static production build in `dist/`                                       |
| `bun run site:preview`           | Single-player site build (online "coming soon"), served locally on :5198 |
| `bun run site:deploy`            | Same build, published to Cloudflare (`site/wrangler.jsonc`)              |
| `bun scripts/server.ts`          | Online room server (WebSocket, and WebTransport when available) on :8787 |
| `bun scripts/sim-race.ts [seed]` | Headless 12-bot race: results, lap times, µs per tick                    |
| `bun test`                       | Sim determinism and robustness, plus the rollback netcode test           |
| `bun run check`                  | Biome + TypeScript (page and cloud Worker)                               |

## How it works

- **The track is one curve.** A seed produces a closed 3D curve with width, banking and elevation. The road mesh, collision, bot racing line, laps, minimap and culling all come from it.
- **One deterministic sim** (`src/sim`) runs at a fixed 60 Hz in plain TypeScript. It uses its own trig and never reads the clock or `Math.random`.
- **Server-authoritative, every kart predicted.** A `Room` (`src/server/room.ts`) runs the race. In solo play it runs inside a Web Worker. The client (`src/net/client.ts`) runs ahead of the server and predicts all karts. When a snapshot arrives it rewinds, replays to the present, and smooths out any correction. Solo, bots and online all use this same path.
- **Renderer** (`src/client/render`): three.js WebGPU with TSL. Toon ramp, ink outline post pass, palette texture, instanced procedural world and karts. It falls back to WebGL 2 automatically.
- **Shell** (`src/client`): title over a live attract race, HUD, results, settings, keyboard, gamepad and touch input, and fully synthesized Web Audio.

See [DESIGN.md](DESIGN.md) for the full design.

## Debug flags

- `?debug`: exposes `window.slipstream` (session, world, tracker, startRace, goTitle; `openGarage`, `spin(angle)`, `looks`, `raceLooks()` for the garage)
- `?autopilot`: the bot brain drives your kart
- `?server=host:port`: online room server to use
- `?cloud=host:port`: cloud Worker to use (accounts, quick play, ranked; honoured on localhost pages only); `?account=2` picks a second local account
- `?rdebug`: exposes renderer internals
- `?webgl`: forces the WebGL 2 backend
- `?theme=canyon`: shows any track in another environment (meadow, canyon, alpine, coast, skyway, city, or 0-5). Visual only: the track shape and the sim are unchanged
