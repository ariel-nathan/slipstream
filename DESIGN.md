# slipstream

An original kart racer for the browser. Open a link and you're driving in under 2 seconds. No sign-up.

## Principles

- Minimal, elegant, polished, just works.
- Everything is generated in code and driven from a seed. The first load stays under ~1 MB compressed.
- One simulation runs everywhere: browser worker, Bun server, and solo mode.
- Original characters, items and tracks. Genre-inspired, never a copy.

## Stack (locked)

| Area               | Choice                                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| Runtime / packages | Bun                                                                                                      |
| Language           | TypeScript                                                                                               |
| Lint / format      | Biome                                                                                                    |
| Git hooks          | Lefthook                                                                                                 |
| Rendering          | three.js (r187+) WebGPU renderer, all shading and compute in TSL, no React                               |
| Physics            | Custom arcade kart physics, fixed 60 Hz, deterministic, in a worker                                      |
| Transport          | WebTransport (datagrams plus one reliable stream), WebSocket fallback behind the same interface          |
| Hosting            | Cloudflare Workers + Durable Objects + D1 for rooms, accounts and ranked (local only for now; see Cloud) |

## The track is one curve

A track is a closed 3D curve that carries width, banking and elevation. It is generated from a seed (`/t/<seed>`), and a daily track comes from the date. Everything else is derived from it:

- road, kerbs and scenery meshes
- collision: project onto the curve to get the lateral offset; walls are the road edges
- bot racing line
- laps, gates, placing, respawn and the minimap
- culling: only track sections near the camera are live

## Netcode (locked): the server runs the race, every kart is predicted

- Up to **12 karts** per room. Bots fill empty seats and take over for anyone who disconnects.
- The same TypeScript simulation runs on the Bun server and the clients at 60 ticks per second. Rendering interpolates between ticks.
- Clients send only inputs: about 6 bytes per tick, with the last few inputs repeated in every packet to survive loss.
- The server sends snapshots about 30 times a second. Kart state is quantized in track space (curve position and lateral offset), about 20 bytes per kart.
- Clients run ahead of the server. They predict all karts, guessing remote players' inputs from their last ones. When a snapshot arrives they rewind to its tick, apply it, and replay to now. Visual errors are smoothed out.
- Clock sync nudges the client's simulation rate by about ±1% to keep its input buffer small.
- The server decides item hits. Clients predict their own item use.
- Determinism is a goal but not required for correctness: plain JS numbers plus our own sin/cos/atan2 (no built-in `Math` trig or transcendental functions in the sim). Replays are inputs plus periodic keyframes.
- Solo mode runs the same server code in a Web Worker over a MessageChannel. Solo, bots and online share one code path.
- Players who join mid-race **spectate until the next race** (online: until the lobby).

## Online lobby

Online rooms (`Room` with `lobby: true`) wait between races instead of starting the next one. Solo rooms race back to back as before.

- **Phases.** `lobby`: no race; bots race an unrecorded preview of the next track that everyone watches. `race`: as before. After the results (`INTERMISSION_TICKS`), or when no member is racing any more, or when the host ends it, the room goes back to `lobby` and ready states reset.
- **Ready.** When every member who isn't watching is ready, a 3 s countdown starts; an un-ready, a newcomer or a settings change cancels it. A lone member starts at once; the host may start any time. All non-watching members are seated in join order. Casual rooms (no host) also start 20 s after a second member readies, with the ready ones; the rest watch that race.
- **Host.** The creator, then the longest present. Only the host changes settings (seed, laps, items, bots), and only if the room's kind allows it.
- **Kinds** (`roomRules`): `private` (invite codes; host controls, bots allowed), `casual` (matchmaker-made, settings locked, bots allowed), `ranked` (settings locked, no bots). With the cloud Worker, all three exist (see Cloud); the Bun room server has only `private`.
- **Grid.** Racing members plus `settings.bots` bots, at most 12, so its size varies by race.
- **Replays.** The room keeps the current race and the previous one; previews are never recorded, so the race before the lobby stays watchable from it.
- **Wire** (protocol v5, additive): server `Lobby` (members with ready/watch/seat/ping, host, settings, countdown, last race), sent before `Welcome`, on every change and once a second in the lobby; client `Ready`, `Settings`, `Start`; `Ping` carries the client's RTT; `RaceInfo` carries laps. `Restart` in a lobby room means "end the race".
- `room.ts` stays free of Bun and Node APIs, so a Durable Object can host it behind the same `Connection` boundary.
- Local dev uses a self-signed certificate valid 14 days or less, pinned on the page with `serverCertificateHashes`.

## Cloud (local for now)

`cloud/` is a Cloudflare Worker. It runs only under `wrangler dev` (workerd plus Miniflare's local D1 and Durable Objects). The config holds no account id and no real resource ids, and nothing has been deployed.

- **Worker** (`cloud/src/index.ts`): the JSON API (`/api/*`, CORS for localhost plus `ALLOWED_ORIGINS`) and WebSocket upgrades for rooms. `/transport` answers `webtransport: null`, so the page goes straight to its WebSocket fallback (Workers can't terminate WebTransport).
- **RoomDO**, one per room code: a thin adapter around `src/server/room.ts`. It turns WebSockets into `Connection`s and drives `room.step()` with a 60 Hz timer loop. It doesn't hibernate, because a race needs the loop anyway. Room settings (kind, seed, expected players) persist in DO storage; the race lives in memory. Empty rooms close after 60 s (private), 30 s (casual) or 5 s (ranked); lobbies idle for 30 min close too. `room.ts` gained only optional hooks: `onResult` (the authoritative finish order), `restart: "never"`, and a per-player account identity.
- **MatchmakerDO**, one global instance: a table of public casual rooms (each RoomDO reports players and phase, with a heartbeat; stale entries are pruned) for **Quick play** (fullest open lobby first; a new room otherwise) and `GET /api/rooms`. It also holds the ranked queue on hibernatable WebSockets plus an alarm. A group forms from the longest-waiting players inside a rating window (5 + 0.5 per second waited, in display points). A match starts at `RANKED_MAX_PLAYERS` (8), or at `RANKED_MIN_PLAYERS` once the oldest has waited `RANKED_FILL_SECONDS`. The local minimum is 2; production should use 4.
- **D1** (`cloud/migrations`): accounts (name, opaque looks JSON, stats, OpenSkill mu and sigma), passkeys, `identities` (the OAuth hook, unused), matches and match_players (rating before and after), and a per-IP-hour guest counter.
- **Accounts.** Guest-first: `POST /api/guest` returns an id and a random secret (stored hashed). It is rate limited per IP (`GUESTS_PER_HOUR`). Tokens are HMAC-SHA256 over `SESSION_SECRET` (from `.dev.vars` locally) and come in three kinds: a 30-day session, a 2-minute room ticket (account, name, room code), and a 5-minute WebAuthn challenge. A passkey (`@simplewebauthn/server`, discoverable credentials, rpID taken from the page's origin) secures a guest account and signs other devices into it. OAuth is a stub at `/api/oauth/*` (501) that would link rows in `identities`.
- **Ranked flow.** Queue → matched (the matchmaker creates the RoomDO with the expected accounts and hands each player a ticket) → the room admits only those tickets and holds them until all have joined (or 20 s with at least 2), then seats them together → lobby with locked settings and no bots (the race starts after 30 s even if someone isn't ready) → one race → result → room closes. The result comes from the room's own simulation, never from clients. Stayers are ranked by finish order. Leavers, no-shows and anyone who sat out tie for last. Ratings use OpenSkill Weng-Lin Plackett-Luce (`cloud/src/rating.ts`, outside `src/sim`). The shown rating is max(0, 100 × (mu − 3σ)). Tiers (Bronze to Diamond) follow 5 placement races. Casual and private races count towards stats only.

**Cost notes** (Workers Paid, as of writing; check current pricing before deploying):

- Requests (API calls, WebSocket upgrades) and D1 rows are tiny next to the free and included allowances. Matches are a handful of rows each.
- SQLite-backed Durable Objects are on the free plan too. The cost that grows is **DO duration**: wall-clock GB-seconds while the object is in memory. A RoomDO holding non-hibernated WebSockets with a 60 Hz loop is billed the whole time anyone is connected, racing or in the lobby. Inbound WebSocket messages count as requests (at a 20:1 discount), and a client sends 60 input frames a second while racing. The lobby's 60 Hz bot preview adds CPU but barely any duration, because duration accrues anyway while sockets are open. So the levers are closing rooms quickly (the empty TTLs above, the 30-minute idle lobby, ranked closing after its race) and, later, pausing the preview loop when nobody is watching or hibernating lobby sockets between races.
- The ranked queue hibernates, so waiting players cost almost nothing between alarm ticks.

**When deploying later:** `wrangler login`; `wrangler d1 create slipstream` and put its id in `wrangler.jsonc`; `wrangler d1 migrations apply slipstream --remote`; `wrangler secret put SESSION_SECRET`; set `ALLOWED_ORIGINS` to the page's origin (passkeys bind to it), `RANKED_MIN_PLAYERS=4`, and build the page with `SLIPSTREAM_CLOUD=https://…`; host the static page (Workers static assets or Pages). Replace the D1 guest counter with a Workers rate-limiting binding or a WAF rule. `cf-connecting-ip` is real only once deployed (locally every client is `local`). WebTransport is unavailable on Workers, so online play is WebSocket-only there.

## Feel and controls

- Steer, hold to drift and release to boost, and an item button.
- Keyboard, gamepad and touch, with a finger-follow touch option.
- Rebindable keys and pad buttons, per-pad glyphs (Xbox, PlayStation, Switch Pro, generic), and short one-shot rumble with its own setting.
- Instant reset. Calm mode turns off flashing and camera shake.

## Items

Three original items, all in the deterministic sim (src/sim/items.ts), encoded in the snapshot and predicted like everything else. One held item at a time; the Item button is an input edge, and holding Brake flips the direction.

- **Gust** (projectile): a ball of air fired forward (backward with Brake) at 48 m/s along the track frame. It reflects off the walls up to 3 times and lasts 4 s. A gust cancels another gust or an eddy it meets.
- **Eddy** (hazard): a whirl dropped 2.6 m behind (tossed 14 m ahead with Brake). It stays 20 s. Up to 16 gusts and eddies live at once; the oldest eddy makes room.
- **Tailwind** (boost): 1.3 s on the existing boost system, plus a small kick.
- **Knock** (gust or eddy hit): 0.9 s with no throttle or drift, 35% steering and a gentle scrub (about 40% of speed). The kart then gets 0.8 s of immunity. Airborne, finished and respawning karts can't be hit, and the thrower is safe from their own item for a moment.
- **Pods**: a row of 4 across the road at 2 places per lap (3 on long tracks), placed away from hairpins and crests. A pod comes back 2 s after it is taken. Picking one up starts a 0.7 s roll, then the item is ready.
- **Roll**: deterministic, from a hash of the seed, tick and kart. It is weighted by position: the leader mostly gets eddies, the back of the pack more tailwinds and gusts. Over 40 races the catch-up stays gentle: place changes go from 148 to 195 per race, skill still decides results (correlation 0.85 → 0.82), and there are about 21 knocks per race.
- **Bots**: they steer for pods and around eddies, fire gusts at karts lined up ahead (backward at a chaser), drop eddies in front of a close chaser, and use tailwinds on straights. Higher skill reacts faster and aims tighter.
- **Setting**: Settings → Items (on by default) reaches the room for solo and new online rooms from the next race. The flag rides in race info (protocol v3).

## Track features

Jumps, pads, mud, oil and sweeper gates, all in the deterministic sim (src/sim/features.ts) and placed from the seed. The numbers and the research behind them are in docs/track-design-research.md.

- **Placement**: `placeFeatures(track, rng)` returns plain pins (`FeaturePin`: kind, s, lat, param) and `expandFeatures` turns them into track-space zones. `Track.features` can carry explicit pins (for track codes); otherwise the seed's pins are used. Features keep 35 m apart and stay off the start straight, jump landings and item pod rows.
- **Jumps**: the generator adds a full-width ramp (most seeds) to its crests (`Track.jumps`). After 0.2 s in the air, Drift + steer spins the kart (22 ticks a turn, hold to chain). A square landing pays 0.5 s of boost per spin (up to 3); landing mid-spin keeps 85% of the speed. The spin is render-only (`KartView.spin`).
- **Pads** at corner exits (2 to 3 a lap): 0.8 s of boost. **Mud** on the inside of a medium corner: slow unless boosting, so the cut is a shortcut that costs a boost. **Oil** on gentle road: a 0.9 s fishtail. **Sweeper gate**: two drums swinging across a straight on a 4 s clock (a function of the tick); a hit knocks the kart aside.
- **Telegraphing**: a warning sign 40 m ahead of every hazard, bright decals, pad chevrons, and flags and a hazard band at ramp lips. Static parts are one merged mesh per track; chevrons and drums are instanced.
- **Snapshot**: per-kart `slip` (oil or knock slide) and `trick` (signed spin ticks); world encoding v7, protocol v8.

## Art (locked): toon shading with an ink outline

- Toon shading, a steady ink outline that fades with distance, hard cascaded shadows, HDR sun and bloom.
- A palette texture (one pixel per colour) so each model is one material and one draw call.
- One main procedural surface shader with triplanar mapping, so few textures are needed. Any textures that are needed use KTX2.
- Gradient sky with a sun disc and flat stylized clouds. Trees are instanced and shaped in the vertex shader.

## Performance rules

- Few materials, with shaders compiled up front (three.js spends most of its startup building shader graphs).
- Watch for duplicate shader modules caused by generated identifiers in instanced meshes.
- Per-instance data lives in storage buffers that upload only on change.
- Shadow passes use simple stand-in geometry.
- Graphics quality is Auto by default (`src/client/quality.ts`, `graphics.ts`). Desktops start on High; phones and tablets start on Medium (WebGPU, 6+ cores, 6+ GB) or Low. Auto then lowers the resolution, down to 60%, until it holds 50+ fps. It raises the resolution again when there is headroom, and steps down one tier between races if resolution alone isn't enough. A tier Auto settled on is remembered for a week. Low, Medium and High are fixed choices; High is the desktop look, unchanged.
- Code is split into modules that load on demand.

## Platforms

Desktop first (keyboard and gamepad). Phones and tablets are supported in landscape: a touch HUD that respects safe areas, a rotate prompt in portrait (it pauses the race), fullscreen and landscape lock on Android, and installing to the Home Screen (web app manifest, icons generated in `scripts/pwa.ts`; no service worker).

## Milestones

1. ✅ Solo time trial on one seeded track: kart feel, drift boost, toon look, 120 fps.
2. ✅ Bots, the full race loop (countdown, laps, results), and ghost racers (your best flying lap per track, stored locally, with live splits).
3. ✅ 12-kart online rooms over WebTransport (WebSocket fallback), with invite codes and links. Runs against a local room server; public hosting is still undecided. A pre-race lobby (see Online lobby): ready up, host-picked track, laps, items and bots, back to the lobby after every race.
4. ✅ A small set of original items (Gust, Eddy, Tailwind; see Items); more tracks (each seed picks an environment: meadow, canyon, alpine or coast, and a layout: classic, speedway or technical), plus a daily track; and broadcast-camera replays (the room records every input plus a keyframe every 5 s, about 130 KB a minute, for the current and previous race; seeking decodes the nearest keyframe and steps forward). A 3D track editor (src/client/editor/) edits the real rendered track: corners, heights, widths, banking, roominess and features are dragged on the road, with undo, snapping, problems shown on the road, quick-start shapes, a sketch tool and an instant test drive. Track codes carry per-corner banking behind flag bit 3, so older codes decode exactly as before.

### Roadmap and backlog

Tracked in GitHub issues, grouped by phase milestones (Worlds, Sound and feel, Community tracks, Launch). Labels: `area:*` (what it touches), `type:*` (feature, bug, chore, spec, decision) and `priority:p0` to `p2`. Issue titles start with the area in capitals, as in `TRACKS: City canals and humpback bridges`.

## Testing

Minimal and never tautological: sim determinism (same inputs give the same state) and track math. Nothing else unless it earns its place.
