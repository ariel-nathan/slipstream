# Mechanics proposals

Research notes on arcade kart racing mechanics and what slipstream does with
them. Each candidate covers what it is and why it is fun, how it touches our
systems, its balance and netcode risk, and a recommendation. Everything that
was built is an optional **race rule** (`src/sim/rules.ts`). Every rule is
off by default, and a race with the defaults plays exactly as it did before
(the golden fingerprint test in `test/mechanics.test.ts` checks this).

Sources: how these mechanics play in Mario Kart (64 through 8 Deluxe and
World), Crash Team Racing (and Nitro-Fueled), Diddy Kong Racing, Sonic &
Sega All-Stars Racing / Transformed, ModNation Racers, Blur, F-Zero, Burnout
and the Forza Horizon series. All names and visuals below are our own.

## What we already have

- A 60 Hz deterministic sim with rollback.
- Three-tier drift boosts, with a feel that is already approved.
- A start boost (good or great launch, or a stall).
- Kart-to-kart contact physics.
- Three items:
  - Gust: a bouncing projectile.
  - Eddy: a hazard left on the road.
  - Tailwind: a boost.
- Pod rows with a roll weighted by place.
- Respawn with grace.
- Bots, replays and ranked rooms.

## Shared design rules for new mechanics

- **Sim-only state.** Per-kart fields are listed in
  `MECHANIC_KART_FIELDS` (`src/sim/mechanics/index.ts`). They are written to
  the snapshot only when some toggle is on. The rules themselves sit in the
  snapshot header: three bytes for speed class, time of day and the flag
  bits. Rollback, resimulation and replays therefore carry them for free.
- **No randomness outside the seed.** Use the hash of (seed, tick, kart),
  as the items already do.
- **Bit-identical defaults.** With a rule off, its code never runs, or it
  multiplies by exactly 1.
- **One module per mechanic** in `src/sim/mechanics/`, with small hooks in
  `world.ts`, `bot.ts` and `items.ts`. To delete a mechanic, remove its flag,
  its module and the lines that call it.
- **Ranked always races the defaults.** `cleanSettings` enforces this.
  Best-lap ghosts are saved only under the default rules.

## Candidates

### Coin-like collectible: Sparks (built)

- **Seen in:** Mario Kart's coins (top speed up to 10, lost when hit) and
  CTR's Wumpa fruit (10 of them juice your items).
- **Why it's fun:** it creates a racing line inside the racing line. There
  is a small reward for clean driving and a sting for getting bumped.
- **Ours:** cyan crystals in lines of 4 across the road, on the centre, left
  or right lane (one line per 130 m, at least 4 lines). Each spark held adds
  +0.6% top speed, up to 10 sparks (+6%). A taken spark comes back after 4 s.
- **Losses:**
  - An item hit or a respawn costs 3.
  - A side jolt of 3.5 m/s or more costs 1, and 7 m/s or more costs 2,
    with a 1 s cooldown.
- **Interactions:**
  - Raises the engine's top speed through `topSpeedFactor`.
  - Bump trade steals one spark.
  - The headlights rule hides sparks outside your lights.
- **Risk:** low.
  - Netcode: one u16 timer per spark spot in the snapshot.
  - Balance: a full stack is about 1 s faster over a two-lap race. That is
    noticeable, but nowhere near an item swing.
- **Recommendation:** keep. It works well with Slipstream and Bump trade.

### Speed classes: Breeze, Gale, Storm, Tempest (built)

- **Seen in:** Mario Kart's 50/100/150/200cc and F-Zero's leagues.
- **Why it's fun:** the same tracks feel new, and players can choose how
  hard the race is.
- **Ours:** speed / accel / handling multipliers per class:

  | Class   | Speed | Accel | Handling |
  | ------- | ----- | ----- | -------- |
  | Breeze  | 0.82  | 0.85  | 0.88     |
  | Gale    | 1     | 1     | 1        |
  | Storm   | 1.15  | 1.12  | 1.08     |
  | Tempest | 1.30  | 1.25  | 1.16     |

  Gale is today's game. Turn rate scales with handling, and drift thresholds
  are measured in class-relative speed, so the approved drift feel scales
  instead of breaking. Gust speed follows the class.
- **Bots:** plan with `classPlanSpeed`:
  - Straights at the class top speed.
  - Grip corners scaled by sqrt(speed × handling).
  - Drift corners scaled by handling.
- **Measured lap times** (8 bots, 4 seeds): Breeze about +18%, Storm about
  −10%, Tempest about −18%, with no extra respawns.
- **Risk:** low. Players will need to retune their muscle memory on
  Tempest.
- **Recommendation:** keep.

### Slipstream / drafting (built)

- **Seen in:** the Mario Kart series, Sonic Racing, every stock-car game.
- **Why it's fun:** being in second place becomes a weapon, and the pack
  stays close.
- **Ours:**
  - **Wake:** a cone up to 22 m behind a kart that is moving at least
    13.6 m/s (0.85 × the 16 m/s minimum).
  - **Charge:** sitting in the wake charges a meter over 1.2 s, with a
    small +5% top-speed pull while charging. Leaving the wake drains the
    meter at twice the charge rate.
  - **Slingshot:** a full meter fires a 0.8 s boost.
  - **Visuals:** at night, the drafted kart's tail lights glow hotter and
    stretch.
- **Bots:** tuck in behind a kart 8 to 30 m ahead.
- **Measured:** 60 to 220 slingshots per 8-kart race. The pack compresses
  and there are more contacts.
- **Risk:** medium for balance (it is a catch-up tool), low for netcode.
- **Recommendation:** keep. With Surge on, a slingshot pays a surge cell
  instead of boosting.

### Mini-turbo tiers (exists) and Boost chain (built)

- **Seen in:** Mario Kart 8's three tiers, and CTR's reserves, where
  chained boosts add up.
- **Ours:** the tiers already exist and are approved. Boost chain makes
  boosts add up to a 3 s cap instead of taking the maximum. A drift also
  charges 1.6× faster while you are boosting, so chaining drift into drift
  is a real skill.
- **Note:** without the faster charging, chaining had no measurable effect,
  because bot boosts never overlap.
- **Risk:** low for netcode. Balance: it rewards CTR-style experts and
  widens the skill gap.
- **Recommendation:** keep as an option.

### Bumping: Bump trade (built)

- **Seen in:** Mario Kart's weight classes, and the side-bash in CTR and
  Sonic.
- **Why it's fun:** contact gets an outcome you can read.
- **Ours:**
  - When two karts touch side to side, the one that drove into the
    contact harder (by at least 1 m/s, with at least 3 m/s combined) wins.
  - The winner gets a 0.4 s boost and steals a spark (if Sparks is on).
  - Both karts then get a 1 s cooldown.
  - Rear-ending does not count, so nobody is rewarded for punting.
- **Bots:** they do not look for trades. They just win or lose the ones
  traffic gives them.
- **Risk:** medium. Contact is not authoritative under rollback, so the
  correction is visible. The cooldown limits how often that happens.
- **Recommendation:** keep, but outside ranked.

### Item power, inspired by ModNation (built)

- **Seen in:** ModNation Racers' item levels.
- **Why it's fun:** a reason to keep taking pods while holding an item, and
  a hold-or-use decision.
- **Ours:**
  - A pod taken while holding an item (after its roll) raises the item's
    level, up to 3.
  - Being hit drops whatever you hold.
  - Levels change the shape of an item, never its target: nothing homes in
    on the leader.

  | Item     | Level 2                      | Level 3                                                                           |
  | -------- | ---------------------------- | --------------------------------------------------------------------------------- |
  | Gust     | Two gusts in a spreading V   | A "squall": four gusts across half the road at 75% speed, dodged by changing lane |
  | Eddy     | One eddy, 1.5× size and life | Three eddies in a staggered fan                                                   |
  | Tailwind | 1.6× length                  | 2× length, plus a shoulder that shoves karts aside                                |

- **Snapshot:**
  - With the rule on, item slots grow from 16 to 24, so default races keep
    their exact slot use.
  - A big eddy is stored as `bounces = 2`.
  - New kart fields: `itemLevel` and `ram`.
- **Bots:** chase pods while they could still level an item. They hold the
  item when a pod row is within 70 m.
- **HUD:** diamond level pips under the item slot.
- **Risk:** medium for balance. Squalls are strong in a pack, so they are
  slower and do not bounce.
- **Recommendation:** keep. Pod rows are sparse (2 to 3 per lap), so
  level 3 is uncommon, which is about right.

### Shared meter: Surge, inspired by ModNation's boost/shield (built)

- **Seen in:** ModNation Racers' shared boost/shield meter. Critics
  credited it with making skill matter more than luck.
- **Ours:** three cells of 120 units each.
- **Filling the meter:**

  | Source                     | Fill                            |
  | -------------------------- | ------------------------------- |
  | Drift held at tier 3       | 1 cell per 1.5 s                |
  | Drift held at tier 2       | Half that rate                  |
  | Landing a Gust or Eddy hit | 1 cell                          |
  | Slingshot (Slipstream)     | 1 cell, instead of a boost      |
  | Neon boost                 | 1 cell, instead of a boost      |
  | Bump trade                 | Half a cell, instead of a boost |

  This makes the meter the "sink" for the other rules rather than another
  stacked speed source.
- **Spending:**
  - The Surge button is `Button.Surge` (32). It is Q on the keyboard and
    d-pad up on a gamepad, both rebindable. On touch, the meter itself is
    the button.
  - Tap (released within 0.2 s): one cell buys a 0.8 s boost.
  - Hold: a shield that drains one cell per 0.5 s and soaks one Gust or
    Eddy hit.
- **Bots:** shield when a gust is less than about 1 s away or an eddy is
  right ahead in their lane. Otherwise they tap on a straight when holding
  two cells, or when the meter is full.
- **Risk:**
  - Button load on touch.
  - Too many speed sources, which is the reason it is a sink.
  - Netcode: low, since it is all sim state.
- **Recommendation:** keep. Of the new rules, it adds the most skill.

### Tricks off jumps (proposed, given to the track agent)

- **What:** a button press at a lip gives a mini-boost on landing, as in
  Mario Kart 7/8 and ModNation.
- **Why handed off:** it depends on the jumps and air time that the track
  agent owns. When it lands, it should pay into Surge.

### Sideswipe, inspired by ModNation (proposed, not built)

- **What:** tap Surge while steering hard toward a kart that is 1.2 to
  3.2 m to the side (and within 1.6 m along the track). The target gets a
  sideways shove and about 0.5 s of reduced steering with roughly 10%
  speed scrub. It costs one cell, refunded on a hit, and the shield blocks
  it.
- **Why not yet:**
  - It overlaps with Bump trade and the Tailwind shoulder.
  - Pinning karts into walls is a real griefing risk.
  - Under rollback, the wobble would have to be server-authoritative,
    like item hits, to avoid ugly corrections.
- **Recommendation:** revisit after playtesting Surge, off in ranked.

### Respawn rules (proposed, small)

- **What:** CTR-style respawns that put you back slightly behind where you
  fell, or Mario Kart's Lakitu delay.
- **Ours today:** an instant reset with a grace period. Sparks already
  adds a cost (−3).
- **Recommendation:** keep what we have. Shorter grace on Tempest is worth
  trying.

### Rubber-banding (proposed: no)

- **What:** speed help for trailing karts (Mario Kart 64, DKR bosses).
- **Recommendation:** no global speed rubber band. Slipstream, place-
  weighted item rolls and Surge already help the back of the pack in ways
  players can see and use, without hidden speed.

### Start boost tiers (exists)

We already have good and great launches and a stall. No change.

## Time of day

### Research

- **Mario Kart night courses** (Moonview Highway, Neo Bowser City, Rainbow
  Road): night is mostly a palette of emissive signage, wet reflections and
  car lights. The gameplay is unchanged; the drama comes from contrast.
- **Forza Horizon's day/night cycle:** the same roads at a different time
  read as a new place. Headlights cut cones out of darkness, and hazards
  you saw clearly at noon arrive late.
- **Burnout's night maps:** tail-light trails sell speed. Bloom on emissive
  parts, rather than real lights, does most of the work.
- **Sonic night zones** (Casino Night, Speed Highway at night): neon lines
  that guide you, and boost pads that glow.
- **Arcade games driven by lighting** (Outrun 2's dusk stages, Wipeout):
  time is a stage mood, and a race that falls from dusk into night is a
  memorable arc.

### What we built

- **Choosing the time.** Time of day is a rule (`TimeOfDay`):
  - **Day** (the default).
  - **Night.**
  - **By track:** a deterministic 30% of seeds are night tracks
    (`trackIsNight`, a hash of the seed).
  - **Dusk:** night falls with the leader's progress and is full at the
    start of the last lap (70% of the way through a one-lap race).
- **Determinism.** `duskLevel(world, track)` is a pure function of the
  world, so server, clients and replays agree. It travels in the rules
  bytes of the race info, the room settings, restarts and the snapshot.
- **Rendering.** It is all emissive geometry, additive decals and bloom,
  with no shadowed point lights:
  - **Night look** (`render/nightlook.ts`): blends the theme's captured
    day values toward `NIGHT_LOOK`: a dark blue zenith and horizon, closer
    blue fog, a cool dim moon in the sun's direction, and a lower
    hemisphere fill. In the sky (`sky.ts`), stars come out and the sun
    disc becomes a moon. All night values sit in one object shaped as a
    look override, ready to move into the art pass's look structure
    (`shadowTint` is reserved for its tinted shadows).
  - **Track lights** (`render/tracklights.ts`): built only from the
    centreline and widths. Lamp posts every 46 m on alternating sides,
    with a warm bulb and a soft pool of light on the road, plus amber and
    white edge markers every 11 m.
  - **Kart lights** (`render/kartlights.ts`): emissive head and tail
    lamps, a faint headlight cone on the road, and red tail streaks that
    stretch with speed and run hot and long while someone drafts you.
  - **Glow materials** (`render/glowmat.ts`): an unlit "solid" material
    with a per-instance colour and an emissive MRT for bloom, and an
    additive "pool" material for fake light. Below full strength, glow
    fades to an unlit grey, so lamps switch on gradually at dusk.
- **Night gameplay.** Two toggles, both off by default, both deterministic,
  both handled by bots:
  - **Neon lanes:** one 48 m glowing lane per 170 m, on the straightest
    stretch. Riding one on the ground for 0.75 s fires a 0.8 s boost (or
    a surge cell). Bots aim for them.
  - **Headlights:** pods, eddies and sparks show only inside your
    headlight cone, which reaches 26 m ahead and widens with distance.
    Bots react only to what their own cone shows (`canSee`).

### Proposed, not built

- A night-only shortcut lit by lamps.
- Reflections on a wet road.
- Lightning flashes that briefly reveal the whole track.

## Day/night and lighting: merge notes

- `render/kartlights.ts` is new and separate from `karts.ts` and
  `kartgeo.ts`. It reads only `KartView` poses.
- `render/tracklights.ts` is new and separate from `scenery.ts` and
  `terrain.ts`.
- `render/index.ts` hooks:
  - `createRuleFx` and `createNightLook`.
  - `night.capture()` at the end of `applyTheme`.
  - `night.apply(level)` and `rulesFx.update` per frame.
  - The optional `RenderFrame.rules`.
- `sky.ts`: `zenith` and `setNight(level, nightSky)`.

## Sounds wanted (audio is out of scope here)

- **Sparks:** a pickup chime, and a scattered tinkle when sparks are
  knocked loose.
- **Slipstream:** a rising whoosh while charging, and a slingshot release.
- **Neon lanes:** a hum while on a lane, and a zap for the boost.
- **Bump trade:** a solid thunk and a small "won" sting.
- **Item power:** a level-up click (rising pitch per level), the squall's
  rushing wall of wind, the big eddy's deeper swirl, and the shoulder
  impact.
- **Surge:** a cell-filled tick, the tap-boost burst, a shield hum while
  held, and a shield "deflect" when it soaks a hit.
- **Night:** ambience (crickets, distant wind), a faint lamp buzz passing
  lamp posts, and a subtle "lights on" swell as dusk falls.
