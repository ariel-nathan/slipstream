# Map concepts: the skyway and the city

Two new environments, each with its own track layout, built from what makes
the classic kart racers' sky-ribbon and town tracks feel the way they do. We
borrowed principles only. Every layout here is generated from a seed, and the
names, art and music are our own.

- **Skyway** (layout `ribbon`): a glowing road high in a night sky.
- **City** (layout `streets`): an old-town street circuit.

## Trying them

| How                             | What                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| `?t=sky-42`, `?t=city-7`        | Skyway or city track number 42 / 7 (any number 1..16777215)                                 |
| **New track**, or a new room    | One roll in three is a skyway or city track; each of the six environments is equally likely |
| Editor, **Setting** / **Style** | Skyway and City, Ribbon and Streets; **Planter** places city street furniture               |
| `?theme=skyway`, `?theme=city`  | Any track drawn in that look (visual only, as before)                                       |

Plain numeric seeds (1..99999, random and daily) still give exactly the
tracks they always did.

## What the research says

These come from a research pass over the series' sky-ribbon courses (SNES to
World) and its town and city courses. The sources are listed at the end.

**Sky ribbons**

1. **They are the finale.** They come last, are hard, and are among the
   longest courses. When a lap gets very long, they use a single lap split
   into sections [2][9][10][23].
2. **Rails follow difficulty.** Rails go on start grids, on loops and
   corkscrews, and on the outside of hard corners. Easy straights and wide
   sweepers are left open [2][5][6][10].
3. **Open edges are signposted.** Courses use arrow holograms before turns,
   striped edges on corners you can cut, and raised humps instead of walls
   [1][3][7].
4. **Falling costs a moment, not the race.** A fall means "a few seconds"
   and usually a few places. Later games start the rescue at once, and roads
   stacked above each other often catch you [8][11].
5. **The road is the light.** The road is translucent or neon, over a
   starfield or a glowing landscape far below. The landmarks are big and
   glowing [2][4][10].
6. **The shape is big and smooth.** Courses use long gradual sweepers, wide
   banked U-turns, an opening drop, and helixes with boosts along them
   [2][4][5][6].

**Towns and cities**

1. **The rhythm.** A wide boulevard with gradual 90° turns is broken up by a
   plaza or roundabout and by narrow alley forks [12][13][19][22].
2. **Pinches are the risk.** A width pinch (3 lanes to 2, a narrow alley) is
   the risky side of a choice [12][13].
3. **Hazards sit on straights and in plazas.** They are placed in rows or
   courtyards, and rarely at an apex. Moving hazards run on a fixed, readable
   cycle [1][13][14].
4. **Hitting traffic should cost less than hitting a wall** [28].
5. **Orientation.** A bridge marks the lap and a tall landmark tells you
   where you are [12][19][22].
6. **Lap pace.** Most laps take about 27 to 42 s at record pace. Finales sit
   at the top of the range [23][26].
7. **Racing line.** Ease off before tight corners. Keep speed swings within
   about ±30%. Lanes are about 1.6 kart widths wide [28].

## Skyway: what was built, and why

| Piece                                                                                                                                                                                                                                                                                                                                                                                            | Principle                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| `ribbon` layout: 1.35 to 1.8 km laps (bots lap in about 48 to 56 s), 6 to 9 corner points, wide hairpins (chord about 58 m), S-bends, 24 m hills with grades capped at 17%, banking up to 22°                                                                                                                                                                                                    | Finale length; the big smooth shape              |
| **Open edges** (`src/sim/edges.ts`): rails on the outside of any corner tighter than 50 m radius and on both sides tighter than 30 m, held 18 m into and out of each corner, and on the start window, jumps, item rows and hazards. Open stretches shorter than 45 m are railed too. About 13 to 45% of the edge is open                                                                         | Rails follow difficulty                          |
| **Falling** (`world.ts`): past the open edge (or 1.5 m under the road) the kart falls, with lap progress held where it went off. Once 5 m down, or after 1.2 s at the most, it is put back on the centreline 6 m behind where it went off, with the usual respawn grace. A fall costs about 1 to 1.2 s plus getting back up to speed (about 2.5 s all told), never a lap, and never gains ground | A short, fair penalty with no soft-lock          |
| **Bots** keep a 1.3 to 1.6 m margin from open edges, both on their racing line and in aim                                                                                                                                                                                                                                                                                                        | Bots stay fair and on the road                   |
| **Neon road**: a slow spectrum along the lap, soft glowing edges (so an open edge reads as the edge of the light) and faint lane bands. It is emissive, so it blooms, and every falloff is smooth                                                                                                                                                                                                | The road is the light; open edges are signposted |
| **Space sky**: stars by day and all round (below the horizon too), the lower sky deepening to the zenith colour, and a soft nebula band. All in the existing sky shader through one uniform                                                                                                                                                                                                      | Starfield backdrop                               |
| **Ground 140 m below**: a dim, unshaped landscape lost in violet haze. No skirts, no pillars                                                                                                                                                                                                                                                                                                     | High in the sky                                  |
| **Glowing hoops** (`render/setpieces.ts`): half thread the road, half float free. One instanced mesh on an unlit emissive material, so they bloom with no ink outline                                                                                                                                                                                                                            | Big glowing landmarks                            |
| Rails in neon palette colours; kart lights always on (render only); its own gentle night override when the night rule is on (`looks.ts`); its own song                                                                                                                                                                                                                                           | Mood                                             |

## City: what was built, and why

| Piece                                                                                                                                                                                                                                                                                                                                                                            | Principle                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `streets` layout: a city-block grid (4 to 6 by 3 to 4 cells, uneven widths, 2 to 4 border cells removed) traced as one loop. That gives 8 to 13 tight corners, mostly 90° (radius down to about 15 m), and laps of 1.1 to 1.3 km (bots lap in about 41 to 48 s). Gentle grades (8% at most) and little banking                                                                   | Gradual 90° turns; lap pace                                      |
| **Roundabout**: one corner becomes a veer out, most of a circle around an island, and a veer back (radius about 22 m). It is on about two tracks in three                                                                                                                                                                                                                        | Plaza / roundabout                                               |
| **Boulevard**: the longest straight widens to 19 m                                                                                                                                                                                                                                                                                                                               | Wide boulevard                                                   |
| **Pinch lane**: one 55 to 170 m straight narrows to 11.5 m                                                                                                                                                                                                                                                                                                                       | Pinches are the risk                                             |
| **Street furniture** (`Feature.Bollard`): 3 or 4 stone planters against the kerb on straights, alternating sides. On a boulevard there may also be a kiosk in the middle of the road that splits it into two lanes. They are solid (they bump you like a sweeper drum does), stand clear of the start, jumps and other features, and always leave well over 60% of the road open | Hazards on straights; furniture as obstacles; softer than a wall |
| **Buildings** (`render/setpieces.ts`): houses and flat-roofed blocks along every street, side by side so they make continuous frontages, a pavement's width back from the kerb, with a second row behind on Medium and High. Two instanced meshes (one draw each), with per-instance wall paint                                                                                  | Streets lined with buildings                                     |
| **Fountain monument** in the roundabout's island, and a clock tower as the landmark                                                                                                                                                                                                                                                                                              | A tall landmark for orientation                                  |
| Paved ground, street trees, warm afternoon light, its own swung street-funk song                                                                                                                                                                                                                                                                                                 | Mood                                                             |
| The existing sweeper gates (fixed cycle, a function of the tick) still appear on long straights                                                                                                                                                                                                                                                                                  | Moving hazards on a readable cycle                               |

## Formats

- **Seeds.** Seeds with bit 29 set (0x20000000 to 0x3FFFFFFF) build the new
  environments: bits 24 to 28 pick the environment, and bits 0 to 23 are the
  track number. `seedLabel` / `parseSeedLabel` convert to and from `sky-N` /
  `city-N`. Plain seeds and custom-code seeds (bit 30) are unchanged.
- **Track codes.** The header keeps env u2 and layout u2. Flag bit 1 adds 4
  to the environment and flag bit 2 adds 4 to the layout, so skyway, city,
  ribbon and streets fit. Older codes have neither bit set, so they decode to
  the same tracks; `test/maps.test.ts` checks four recorded codes byte for
  byte. Feature kind 6 is a bollard, with its radius in the param.
- **Protocol.** `PROTOCOL_VERSION` is now 12. Older peers would build other
  tracks from the new seeds and know neither the edges nor the bollards.

## Left for later

- Canals and humpback bridges, alley shortcuts (a second road), and crossing
  trams. Each needs either branching roads (the track is one curve) or new
  moving-obstacle kinds.
- Arrow signs before open skyway corners. The glowing edge is the only
  telegraph for now.
- Lit windows in the city at night.

## Sources

1. https://www.mariowiki.com/Rainbow_Road_(Super_Mario_Kart)
2. https://www.mariowiki.com/Rainbow_Road_(Mario_Kart_64)
3. https://www.mariowiki.com/Rainbow_Road_(Mario_Kart:_Super_Circuit)
4. https://www.mariowiki.com/Rainbow_Road_(Mario_Kart:_Double_Dash!!)
5. https://www.mariowiki.com/Rainbow_Road_(Mario_Kart_DS)
6. https://www.mariowiki.com/Rainbow_Road_(Mario_Kart_Wii)
7. https://www.mariowiki.com/Rainbow_Road_(Mario_Kart_7)
8. https://www.mariowiki.com/Rainbow_Road_(Mario_Kart_8)
9. https://www.mariowiki.com/Rainbow_Road_(Mario_Kart_World)
10. https://www.mariowiki.com/Rainbow_Road
11. https://www.mariowiki.com/Lakitu_(Mario_Kart_referee)
12. https://www.mariowiki.com/Delfino_Square
13. https://www.mariowiki.com/Toad%27s_Turnpike
14. https://www.mariowiki.com/Coconut_Mall
15. https://www.mariowiki.com/Moo_Moo_Meadows
16. https://www.mariowiki.com/Koopa_Cape
17. https://www.mariowiki.com/DK_Pass
18. https://www.mariowiki.com/Toad_Harbor
19. https://www.mariowiki.com/Tokyo_Blur
20. https://www.mariowiki.com/Ninja_Hideaway
21. https://www.mariowiki.com/Piranha_Plant_Cove
22. https://www.mariowiki.com/Crown_City
23. https://www.mariowiki.com/Mario_Kart_64 (course lengths table)
24. https://mkwrs.com/mk64/
25. https://mkwrs.com/mkwii/ (non-shortcut table)
26. https://mkwrs.com/mk8dx/
27. https://hquin20.github.io/Data334_Blog/posts/mario_kart_blog (fan analysis of shortcut savings)
28. https://www.gamedeveloper.com/design/a-rational-approach-to-racing-game-track-design
