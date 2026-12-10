# Track design notes: features

What makes kart-racer tracks memorable and fun, according to public design write-ups, developer interviews and community references, and the rules slipstream takes from them. We take principles only. No layouts, set pieces, characters or looks come from any game, and every number below is our own, in our units (m, m/s, ticks at 60 Hz). The code lives in `src/sim/features.ts` (placement, effects, bots), `src/sim/track.ts` (ramps and crests) and `src/client/render/features.ts` (the look).

## What the research says

**Lap length and rhythm.** A clean lap of 40 to 70 s is the sweet spot for a hobby kart racer's tracks [1]. Top-level records on a big commercial racer sit around 27 to 40 s a lap [14], and a mobile arcade racer aims for about 90 s laps with 3 to 4 shortcuts [19]. Good tracks mix bends and straights so the pace keeps changing [12][13][22], and a straight should never push the speed past what the next corner can take [10]. Put landmarks at transitions so players learn the track by its moments [10][17].

**Width.** About 1.6 car widths per lane, with shoulders of 0.5 to 0.75 car widths [11]. The start line should be wide, and walls should be honest: no invisible walls [1].

**Boost pads.** Use them sparingly and leave whole sections without them, or they stop meaning anything [2]. A pad is a short burst on the existing boost [6]. Boosts in the reference games add about 20 to 40% top speed: a mini-turbo about +20% [3][8], a trick about +30%, the item mushroom about +40% (which also ignores off-road) [5].

**Jumps and tricks.** A mandatory jump spans the full road width, with a straight run-up and a wide landing [1]. In one well-documented racer a trick counts if pressed up to 13 frames before takeoff or 10 after, and pays a 40 to 100 frame boost [4][7]. Another rewards hang time [15], and hopping at the lip adds airtime there. Spin tricks in the air with a boost per rotation, and a wobble for landing mid-spin, come from a track-creation-focused racer [18]. Flight sections should stay confined, so a jump is a moment and not the whole track [20].

**Shortcuts.** A shortcut should be a discovery [12], and its gain small: within 1 s of the main route, never more than 2 s [2]. A shortcut that costs a resource (a boost item through rough ground) keeps it a decision rather than a must [5].

**Hazards.** Hazards must be visible early and readable at speed: one team made their waves readable by giving them whitecaps [13]. Moving obstacles need a fixed, learnable rhythm and an early view [1]. Items keep everyone in the race [12], and one big racer weights item odds by distance from the leader [9][16].

**Procedural placement.** The closest precedent for placing features automatically is a creation-focused racer whose editor "auto-populates" a drawn track with props and hazards, which the player then adjusts [18][21].

## Rules adopted

| Rule                               | Value                                                                                                                                                            | Where                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Lap time (bots, best lap)          | 40 to 49 s, mean 45 s (44.8 s before features)                                                                                                                   | measured over seeds 1 to 12 |
| Spacing between features           | at least 35 m (about 1.2 s at top speed)                                                                                                                         | `FEATURE_GAP`               |
| Start straight kept clear          | 90 m behind the line, 70 m after it                                                                                                                              | `START_CLEAR_*`             |
| Item pod rows kept clear           | ±18 m                                                                                                                                                            | `POD_CLEAR`                 |
| Jump run-up and landing kept clear | 20 m before the run-up, 55 m after the lip                                                                                                                       | `JUMP_CLEAR_*`              |
| Jumps per track                    | crests where the road allows, plus one ramp (90% of seeds, always if no crest); 60 of 60 test seeds have a jump                                                  | `track.ts`                  |
| Ramp shape                         | run 15 ±4 m, lip slope 0.2 ±0.05, full road width, at least 140 m from a crest                                                                                   | `RAMP_*`                    |
| Air trick                          | Drift + steer (≥30% lock) after 12 ticks in the air; 22 ticks per spin; hold Drift to chain                                                                      | `TRICK_*`                   |
| Trick pay-out                      | 30 boost ticks per spin landed square, up to 3 spins; landing mid-spin keeps 85% of the speed                                                                    | `landTrick`                 |
| Pads per lap                       | 2, or 3 on tracks of 1150 m and more; never none                                                                                                                 | `placeFeatures`             |
| Pad position                       | corner exits onto at least 70 m of straight (then 40 m, then 25 m), 65% on the track-out side; 60% of ramps get a pad on the run-up                              | `PAD_FITS`                  |
| Pad effect                         | 0.8 s boost plus a +3 m/s kick                                                                                                                                   | `PAD_BOOST_TICKS`           |
| Mud per lap                        | 1, or 2 on technical layouts                                                                                                                                     | `placeFeatures`             |
| Mud position                       | inside of a medium corner (over 0.7 rad, peak curvature over 1/48 m), 14 to 30 m long, across 40% of the road from the inside wall                               | `MUD_DEPTH`                 |
| Mud effect                         | speed capped at 38% of top speed, acceleration ×0.4; a boost ignores it                                                                                          | `MUD_*`                     |
| Mud as a shortcut                  | with a boost the cut is 0.2 to 0.4 s faster; without, 0 to 0.45 s slower (inside the 1 s / 2 s rule)                                                             | measured                    |
| Oil per lap                        | 1, or 2 on tracks of 1250 m and more                                                                                                                             | `placeFeatures`             |
| Oil position                       | gentle road (curvature under 1/90 m for ±15 m), within ±40% of the half width                                                                                    | `placeFeatures`             |
| Oil effect                         | 0.9 s slide: grip 2.5, steering 45%, a fishtail out and back; costs 0.6 to 1.15 s                                                                                | `OIL_*`                     |
| Sweeper gate                       | tracks of 1050 m and more, on a 70 m straight (else 50 m): two drums 20 m apart on a 4 s cycle                                                                   | `SWEEP_*`                   |
| Sweeper fairness                   | 4.2 m to the wall at full swing (a lane is always open); the second drum lags by the travel time between them                                                    | `SWEEP_EDGE`, `SWEEP_LAG`   |
| Sweeper hit                        | keeps 70% of forward speed, +5 m/s sideways, a short slide; costs 0.4 to 1 s                                                                                     | `stepSweepers`              |
| Telegraphing                       | yellow warning sign on the barrier 40 m (1.3 s) ahead of mud, oil, sweepers and jumps; bright decals; flags and a hazard band at ramp lips; arrows on the run-up | `render/features.ts`        |
| Readability for 12 karts           | every hazard leaves at least 60% of the road clear                                                                                                               | placement rules             |

## Bots

Bots aim for pads within 45 m, keep off mud and oil (their racing line is pushed away from them), cut through mud when a boost outlasts it and fire a held Tailwind 8 to 22 m before it, time sweeper gates against the drums' known clock, and spin in the air when a ballistic look-ahead says the flight has room (chaining spins on long flights). Each choice is gated by a per-lap roll weighted by skill, so weaker bots miss more of them.

## Left out

- **Gliding.** Not built. Flights stay short and confined, which the research favours [20].
- **Branching shortcuts** (on most tracks). The track is one curve with walls at the road edge (see DESIGN.md), so a true alternate route needs a second curve. Only city tracks have one, the alley (`src/sim/branch.ts`, docs/map-concepts.md). Elsewhere the mud cut on the inside of a corner plays the shortcut's role: a choice that pays only with a boost.

## References

1. SuperTuxKart wiki, "Making Tracks: Gameplay Fundamentals". https://supertuxkart.net/Making_Tracks:\_Gameplay_Fundamentals
2. SuperTuxKart wiki, "Making Tracks: Advanced Gameplay Design". https://supertuxkart.net/Making_Tracks:\_Advanced_Gameplay_Design
3. Mario Kart Wii TAS wiki, "Miniturbo". https://wiki.mkwtas.com/wiki/Miniturbo
4. Mario Kart Wii TAS wiki, "Trick". https://wiki.mkwtas.com/wiki/Trick
5. Mario Kart Wii TAS wiki, "Boost". https://wiki.mkwtas.com/wiki/Boost
6. Super Mario Wiki, "Dash Panel". https://www.mariowiki.com/Dash_Panel
7. Super Mario Wiki, "Trick". https://www.mariowiki.com/Trick
8. Super Mario Wiki, "Mini-Turbo". https://www.mariowiki.com/Mini-Turbo
9. Super Mario Wiki, "Item Box". https://www.mariowiki.com/Item_Box
10. Game Developer, "A Rational Approach to Racing Game Track Design". https://www.gamedeveloper.com/design/a-rational-approach-to-racing-game-track-design
11. Game Developer, "The Fundamentals of Arcade-Style Racing Track Design". https://www.gamedeveloper.com/design/feature-the-fundamentals-of-arcade-style-racing-track-design
12. Nintendo, Iwata Asks: Mario Kart 7, "Instantly Enjoyable But Deep". https://nintendo.com/en-gb/Iwata-Asks/Iwata-Asks-Mario-Kart-7/Vol-2-In-house-Staff/2-Instantly-Enjoyable-But-Deep/2-Instantly-Enjoyable-But-Deep-231022.html
13. Nintendo, Ask the Developer Vol. 18: Mario Kart World, Chapters 2 and 3. https://www.nintendo.com/en-gb/News/2025/May/Ask-the-Developer-Vol-18-Mario-Kart-World-Chapter-2-2832717.html and https://www.nintendo.com/en-gb/News/2025/May/Ask-the-Developer-Vol-18-Mario-Kart-World-Chapter-3-2832747.html
14. Mario Kart 8 Deluxe world records. https://mkwrs.com/mk8dx/
15. Activision support, "Crash Team Racing Nitro-Fueled gameplay tips". https://support.activision.com/content/atvi/support/web/en/crash-team-racing/articles/crash-team-racing-nitro-fueled-gameplay-tips.html
16. Kotaku, "The Maker of Mario Kart Justifies the Blue Shell". https://kotaku.com/the-maker-of-mario-kart-justifies-the-blue-shell-5780082
17. Magnopus, "The art of designing a memorable race track". https://www.magnopus.com/blog/the-art-of-designing-a-memorable-race-track
18. PlayStation Blog, "ModNation Racers Track Studio walkthrough". https://blog.playstation.com/2009/12/23/modnation-racers-track-studio-walkthrough-with-track-designer-mark-riddell/
19. App Store story on Asphalt 9. https://apps.apple.com/us/story/id1441913825
20. Nintendo Everything, Sumo on making Sonic & All-Stars Racing Transformed. https://nintendoeverything.com/sumo-on-making-sonic-all-stars-racing-transformed-mario-kart-7-reaction-open-to-another-sequel/
21. Game Informer, ModNation Racers preview (2010). https://gameinformer.com/games/modnation_racers/b/ps3/archive/2010/03/11/preview
22. Samuel Bigos, "Words on Mario Kart World". https://samuelbigos.github.io/posts/words-on-mario-kart-world.html
