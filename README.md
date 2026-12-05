# slipstream

An original kart racer for the browser. Toon world, seeded tracks, 12 karts, drift boosts and slipstreams. Built with WebGPU and Bun.

```sh
bun install
bun dev          # http://localhost:5173
```

Press **Race**. Every track is a seed: `?t=1234` shares one.

## Controls

|                                | Keyboard      | Gamepad            | Touch                   |
| ------------------------------ | ------------- | ------------------ | ----------------------- |
| Steer                          | ← → / A D     | Left stick / D-pad | Finger-follow or halves |
| Accelerate                     | ↑ / W         | RT / A             | Automatic               |
| Brake / reverse                | ↓ / S         | LT / B             | Brake button            |
| Drift (hold, release to boost) | Space / Shift | RB / X             | Drift button            |
| Reset to track                 | R             | Y                  | —                       |
| Pause                          | Esc / P       | Start / View       | Pause button            |

Rebind keys and buttons in Settings → Controls (Esc and Start always pause; steering stays on arrows / A D and stick / d-pad). Button glyphs match your pad (Xbox, PlayStation, Switch Pro), and gamepads rumble on drift tiers, boosts, hard bumps, the start and the finish (Settings → Vibration; independent of calm mode, since it isn't visual).

Drift through corners to charge cyan → amber → magenta boosts. Tuck in behind a kart to fill your slipstream and slingshot past.

## Scripts

| Command                          | What it does                                                             |
| -------------------------------- | ------------------------------------------------------------------------ |
| `bun dev`                        | Dev server with hot reload                                               |
| `bun run build`                  | Static production build in `dist/`                                       |
| `bun scripts/server.ts`          | Online race server (WebSocket, and WebTransport when available) on :8787 |
| `bun scripts/sim-race.ts [seed]` | Headless 12-bot race: results, lap times, µs per tick                    |
| `bun test`                       | Sim determinism and robustness, plus the rollback netcode test           |
| `bun run check`                  | Biome + TypeScript                                                       |

## How it works

- **The track is one curve.** A seed produces a closed 3D curve with width, banking and elevation. The road mesh, collision, bot racing line, laps, minimap and culling all come from it.
- **One deterministic sim** (`src/sim`) runs at a fixed 60 Hz in plain TypeScript. It uses its own trig and never reads the clock or `Math.random`.
- **Server-authoritative, every kart predicted.** A `Room` (`src/server/room.ts`) runs the race. In solo play it runs inside a Web Worker. The client (`src/net/client.ts`) runs ahead of the server and predicts all karts. When a snapshot arrives it rewinds, replays to the present, and smooths out any correction. Solo, bots and online all use this same path.
- **Renderer** (`src/client/render`): three.js WebGPU with TSL. Toon ramp, ink outline post pass, palette texture, instanced procedural world and karts. It falls back to WebGL 2 automatically.
- **Shell** (`src/client`): title over a live attract race, HUD, results, settings, keyboard, gamepad and touch input, and fully synthesized Web Audio.

See [DESIGN.md](DESIGN.md) for the full design.

## Debug flags

- `?debug`: exposes `window.slipstream` (session, world, tracker, startRace, goTitle)
- `?autopilot`: the bot brain drives your kart
- `?rdebug`: exposes renderer internals
