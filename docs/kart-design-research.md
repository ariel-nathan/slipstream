# Kart and driver design: research notes

How the karts and drivers were redesigned, and why. We studied comparable games
and stylized low-poly guides for **principles only**. Every body, driver,
helmet, wheel and face in slipstream is our own design. Nothing recreates a
character, kart, logo or mascot from another game.

## What comparable games do

**Mario Kart 8 / World (Nintendo).**

- The kart is a frame for the character. The driver sits high and is big
  relative to the kart, so the kart reads from behind at chase-cam distance.
- Bodies are a few large, smooth, rounded masses rather than many small details.
- The developers describe a kart's silhouette and its proportions to the
  driver as the first thing they tune.
- Animation carries the personality: drivers lean into turns, look at rivals,
  flinch at hits and celebrate tricks and finishes.

**Crash Team Racing Nitro-Fueled (Beenox).**

- The remake rebuilt the original low-poly karts with high-quality
  geometry and kept the chunky proportions.
- Big wheels, exaggerated intakes and exhausts, and bold two-tone paint
  with clear decal zones.
- Exhaust flames and boost trails come from obvious, oversized pipes.

**Sonic racers (Team Sonic Racing, Sonic Racing CrossWorlds).**

- Each vehicle has a strong character colour and a shape language of its own
  (swept, pointed, round).
- In the CrossWorlds interview, the team describes picking vehicle parts as a
  personality choice, and wanting even small parts to read clearly in motion.

**Licensed kart racers (Garfield Kart, Nickelodeon Kart Racers).**

- On a small budget, the best-reading karts use simple primitive shapes,
  saturated paint and a big character head.
- The weakest ones are crude boxes with flat shading.
- The lesson is that proportion, colour blocking and animation do most of
  the work, not polygon count.

**Stylized indie racers.**

- Smooth shading on round forms, a cel band or a rim light for edge
  definition, ink outlines, and secondary motion (antennas, flags, scarves)
  that sells speed for free.

## Principles from stylized low-poly guides

- **Silhouette first.** A shape must read as a black fill at thumbnail size.
  Strong silhouettes come from a few big, distinct masses and exaggerated
  proportions, not surface detail (Creative Bloq; Mitchell et al., TF2).
- **Exaggerate.** Big head and helmet, chunky gloves and shoes, slim limbs,
  oversized wheels and pipes.
- **Bevels and rounding.** Rounded edges catch light and make low-poly look
  intentional. Spend polygons on silhouette curves and leave flat areas
  cheap (80.lv; Game Developer, "how to make low poly look good").
- **Smooth vs flat shading by intent.** Use smooth normals on organic,
  friendly forms (bubble, drivers, helmets) and faceted normals on
  aggressive forms (wedge) and on small plates and decals.
- **Rim light / cel band.** A view-dependent rim separates a saturated kart
  from the background at a distance (Unity Toon Shader docs; TF2 paper).
- **Colour blocking.** Use two or three large colour zones per kart: primary
  paint, accent and neutral metal. Decals go on clear, flat zones.
- **Secondary motion and the 12 principles.** Squash, overlap and
  follow-through on antennas and flags, anticipation in the lean, and
  appeal in eyes that blink and look (Lasseter 1987; Game Developer, "12
  principles of animation in video games").
- **Readability at small size.** Faces are high-contrast dots: white sclera,
  ink pupil and a glint. Readable features matter more than modelled detail.

## How we applied them

| Principle                | Where                                                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Few big rounded masses   | Rounded box, superellipsoid ("blob"), lofted hull and capsule primitives (`kartprims.ts`) replace raw boxes                                                                                                               |
| Smooth vs flat by intent | Bubble, drivers and helmets are smooth; the wedge is faceted throughout; plates and decals are flat                                                                                                                       |
| Silhouette               | Classic: side pods, nose cone, tall wing. Bubble: egg with frog eyes and grin. Wedge: chamfered dart with swept fins. Buggy: roll cage, light bar, spare tyre, flag                                                       |
| Readable faces           | Big white eyes with ink pupils and glints on every helmet visor and on the bubble kart's front, plus a grin and blush cheeks                                                                                              |
| Secondary motion         | Antenna and flag whips on a spring (acceleration, steering and bumps), scarf tails flutter                                                                                                                                |
| Acting                   | Driver leans into turns and turns the head with steering and drift, looks back over a shoulder after an item hit (eyes squeezed shut), celebrates at the finish (arm up waving, fist pumping, bouncing), blinks at random |
| Rim light                | A soft view-dependent rim in the kart material's output stage; it doesn't feed bloom and is easy to switch off (`RIM` in `materials.ts`)                                                                                  |
| Colour blocking          | Primary paint on the main masses, accent on wings, bumpers, cage and rims, white flashes and number boards, dark metal for mechanical parts                                                                               |
| Cheap enough for phones  | Shared vertices are deduplicated into indexed geometry, small parts stay boxes, and the existing one-draw-call gating architecture is kept                                                                                |

## Sources

- Nintendo, Classic Mini SNES developer interview, Vol. 4: Super Mario Kart (2017):
  https://www.nintendo.com/en-gb/News/2017/October/Nintendo-Classic-Mini-SNES-developer-interview-Volume-4-Super-Mario-Kart-1286739.html
- Nintendo, Ask the Developer Vol. 18, Mario Kart World, chapter 3 (2025):
  https://www.nintendo.com/en-gb/News/2025/May/Ask-the-Developer-Vol-18-Mario-Kart-World-Chapter-3-2832747.html
- Crash Team Racing Nitro-Fueled, Wikipedia:
  https://en.wikipedia.org/wiki/Crash_Team_Racing_Nitro-Fueled
- GamesRadar, how Beenox built Nitro-Fueled:
  https://www.gamesradar.com/how-beenox-is-building-a-love-letter-to-the-original-crash-team-racing-in-nitro-fueled
- Automaton, Sonic Racing CrossWorlds developer interview:
  https://automaton-media.com/en/interviews/sonic-racing-crossworlds-is-like-a-party-game-on-the-outside-but-tuned-like-a-fully-skill-based-racing-game-on-the-inside-developers-say/
- 80.lv, "The soul of low poly characters":
  https://80.lv/articles/the-soul-of-low-poly-characters/
- Game Developer, "How to make low poly look good":
  https://www.gamedeveloper.com/design/how-to-make-low-poly-look-good
- Creative Bloq, designing recognisable characters with strong silhouettes:
  https://www.creativebloq.com/art/character-design/how-to-design-instantly-recognisable-characters-using-strong-silhouettes
- J. Lasseter, "Principles of Traditional Animation Applied to 3D Computer
  Animation", SIGGRAPH 1987:
  https://www.evl.uic.edu/ralph/508S98/lasseter.pdf
- Game Developer, "The 12 principles of animation in video games":
  https://www.gamedeveloper.com/production/the-12-principles-of-animation-in-video-games
- Unity Toon Shader, rim light documentation:
  https://docs.unity3d.com/Packages/com.unity.toonshader@0.8/manual/Rimlight.html
- J. Mitchell, M. Francke, D. Eng, "Illustrative Rendering in Team Fortress
  2", NPAR 2007:
  https://www.cs.princeton.edu/courses/archive/fall10/cos426/papers/mitchell07.pdf
