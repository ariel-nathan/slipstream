# slipstream

An original kart racer for the browser. Open a link and you're driving in under 2 seconds. No sign-up.

## Principles

- Minimal, elegant, polished, just works.
- Everything is generated in code and driven from a seed. The first load stays under ~1 MB compressed.
- One simulation runs everywhere: browser worker, Bun server, and solo mode.
- Original characters, items and tracks. Genre-inspired, never a copy.

## Stack (locked)

| Area               | Choice                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| Runtime / packages | Bun                                                                                             |
| Language           | TypeScript                                                                                      |
| Lint / format      | Biome                                                                                           |
| Git hooks          | Lefthook                                                                                        |
| Rendering          | three.js (r187+) WebGPU renderer, all shading and compute in TSL, no React                      |
| Physics            | Custom arcade kart physics, fixed 60 Hz, deterministic, in a worker                             |
| Transport          | WebTransport (datagrams plus one reliable stream), WebSocket fallback behind the same interface |
| Hosting            | Undecided, deferred                                                                             |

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
- **Ready.** When every member who isn't watching is ready, a 3 s countdown starts; an un-ready, a newcomer or a settings change cancels it. A lone member starts at once; the host may start any time. All non-watching members are seated in join order.
- **Host.** The creator, then the longest present. Only the host changes settings (seed, laps, items, bots), and only if the room's kind allows it.
- **Kinds** (`roomRules`): `private` (invite codes; host controls, bots allowed), `casual` (matchmaker-made, settings locked, bots allowed), `ranked` (settings locked, no bots). Only `private` exists today.
- **Grid.** Racing members plus `settings.bots` bots, at most 12, so its size varies by race.
- **Replays.** The room keeps the current race and the previous one; previews are never recorded, so the race before the lobby stays watchable from it.
- **Wire** (protocol v5, additive): server `Lobby` (members with ready/watch/seat/ping, host, settings, countdown, last race), sent before `Welcome`, on every change and once a second in the lobby; client `Ready`, `Settings`, `Start`; `Ping` carries the client's RTT; `RaceInfo` carries laps. `Restart` in a lobby room means "end the race".
- `room.ts` stays free of Bun and Node APIs, so a Durable Object can host it behind the same `Connection` boundary.
- Local dev uses a self-signed certificate valid 14 days or less, pinned on the page with `serverCertificateHashes`.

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
4. ✅ A small set of original items (Gust, Eddy, Tailwind; see Items); more tracks (each seed picks an environment: meadow, canyon, alpine or coast, and a layout: classic, speedway or technical), plus a daily track; and broadcast-camera replays (the room records every input plus a keyframe every 5 s, about 130 KB a minute, for the current and previous race; seeking decodes the nearest keyframe and steps forward). A track editor is still a maybe and isn't scheduled.

### Later (backlog, not scheduled)

- Driver and kart customization.
- Accounts.
- Casual and ranked rooms (the room kinds exist; a matchmaker would create them).
- Matchmaking.
- More to come.

## Testing

Minimal and never tautological: sim determinism (same inputs give the same state) and track math. Nothing else unless it earns its place.
