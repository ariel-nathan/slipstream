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
- Players who join mid-race **spectate until the next race**.
- Local dev uses a self-signed certificate valid 14 days or less, pinned on the page with `serverCertificateHashes`.

## Feel and controls

- Steer, hold to drift and release to boost, and an item button (once items exist).
- Keyboard, gamepad and touch, with a finger-follow touch option.
- Rebindable keys and pad buttons, per-pad glyphs (Xbox, PlayStation, Switch Pro, generic), and short one-shot rumble with its own setting.
- Instant reset. Calm mode turns off flashing and camera shake.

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
- Phones start on the Low quality preset (no auto-detection). Players can change quality at any time, with a resolution scale and a 30/60/Max frame cap.
- Code is split into modules that load on demand.

## Platforms

Desktop first (keyboard and gamepad). Mobile works from day one on the Low preset and gets polish later.

## Milestones

1. ✅ Solo time trial on one seeded track: kart feel, drift boost, toon look, 120 fps.
2. ✅ Bots, the full race loop (countdown, laps, results), and ghost racers (your best flying lap per track, stored locally, with live splits).
3. ✅ 12-kart online rooms over WebTransport (WebSocket fallback), with invite codes and links. Runs against a local room server; public hosting is still undecided. No pre-race lobby yet: joiners spectate until the next race.
4. A small set of original items (projectile, hazard, boost), more tracks, broadcast-camera replays, and maybe a track editor.

### Later (backlog, not scheduled)

- Driver and kart customization.
- Accounts.
- Lobbies: casual and ranked.
- Matchmaking.
- Full mobile optimization and support (performance, touch controls and UI polish, iOS and Android).
- More to come.

## Testing

Minimal and never tautological: sim determinism (same inputs give the same state) and track math. Nothing else unless it earns its place.
