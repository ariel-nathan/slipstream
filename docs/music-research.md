# Music notes: what kart-racer soundtracks do

This is what public sources say about the music of kart racers, and how slipstream's soundtrack uses it. We took **stylistic parameters only**: tempo, key and mode, metre, form, instrumentation, and how the music reacts to the race. No melody, chord progression, hook or riff comes from any game. Every pattern in `src/client/audio/songs.ts` is original. The numbers below come from community wikis and crowd-sourced transcriptions (MarioWiki infoboxes, Hooktheory TheoryTabs), so treat them as close, not exact.

## Tempo and key, by track type

| Game              | Track (type)                  |     BPM | Key / mode                  | Metre | Notes                                                      | Src |
| ----------------- | ----------------------------- | ------: | --------------------------- | ----- | ---------------------------------------------------------- | --- |
| Mario Kart 8      | Title screen (title)          |     140 | E / G / B Mixolydian, E, E♭ | 4/4   | Jazz fusion, live band; shorter intro-less loop on return  | 1   |
| Mario Kart 8      | Mario Kart Stadium (circuit)  |     146 | C Mixolydian, E♭ Mixolydian | 4/4   | Orchestral, ceremonial; modulates up a minor third         | 2   |
| Mario Kart 8      | Mario Circuit (circuit)       |     144 | D Mixolydian                |       |                                                            | 3   |
| Mario Kart 8      | Sweet Sweet Canyon (themed)   |     124 | C, E♭                       | 2/2   | Toy sounds, light violin                                   | 4   |
| Mario Kart 8      | Dragon Driftway (themed)      |     123 | E minor pentatonic          |       | Erhu, slap bass, four-on-the-floor                         | 5   |
| Mario Kart 8      | Bowser's Castle (castle)      |     120 | D minor                     |       | Heavy guitar                                               | 3   |
| Mario Kart 8      | Rainbow Road (finale)         |     164 | D, F, A♭                    |       | Two modulations up a minor third                           | 6   |
| Mario Kart 8      | Battle Stadium (battle)       |     150 | F                           |       |                                                            | 3   |
| Mario Kart World  | Rainbow Road (finale)         |     158 | D                           | 4/4   | Synth, strings, horns; grander arrangement on the last lap | 7   |
| Mario Kart World  | Crown City (city)             |     128 |                             | 4/4   |                                                            | 8   |
| Mario Kart World  | Whistlestop Summit (mountain) |     140 |                             | 4/4   |                                                            | 8   |
| Mario Kart World  | Mario Bros. Circuit (circuit) |     155 | C                           | 4/4   |                                                            | 8   |
| Mario Kart Wii    | Coconut Mall (themed)         |     133 | B                           | 4/4   | Latin                                                      | 8   |
| Mario Kart Wii    | Mario Raceway (circuit)       |     139 | C Dorian                    | 4/4   |                                                            | 8   |
| Mario Kart Wii    | Toad's Factory (industrial)   |     220 | C minor                     | 4/4   | Outlier: fast, minor                                       | 8   |
| Super Mario Kart  | Mario Circuit (circuit)       |     134 | D, F                        | 4/4   | Up a minor third; separate "final lap" cue per course      | 9   |
| Mario Kart 64     | Results, 1st–4th (results)    |     160 | C                           |       | Jazz fusion; a 5th–8th version exists too                  | 10  |
| Diddy Kong Racing | Title (title)                 |     185 | A                           | 4/4   |                                                            | 11  |
| Diddy Kong Racing | Lobby / hub (lobby)           | 106–121 | D; E Dorian                 | 4/4   | Calmer than the races                                      | 11  |
| Diddy Kong Racing | Ancient Lake (lake)           |     126 | G                           | 4/4   |                                                            | 11  |
| Diddy Kong Racing | Fossil Canyon (canyon)        |     126 | G                           | 4/4   |                                                            | 11  |
| Diddy Kong Racing | Everfrost Peak (snow)         |     144 | G                           | 4/4   |                                                            | 11  |
| Diddy Kong Racing | Walrus Cove (snow)            |      98 | D                           | 2/4   | Felt in 2: fast-sounding at a low BPM                      | 11  |
| Diddy Kong Racing | Pirate Lagoon (coast)         |     132 | C                           | 4/4   |                                                            | 11  |
| Diddy Kong Racing | Taj's challenge (challenge)   |     138 | D harmonic minor            | 4/4   |                                                            | 11  |
| Team Sonic Racing | Sky Road (race)               |     185 | D                           | 4/4   | Rock / electronic, Sonic-fast                              | 12  |
| Team Sonic Racing | Bingo Party (race)            |     160 | B minor                     | 4/4   |                                                            | 12  |

What it adds up to:

- **Race music sits at 120–165 BPM**, most often 125–146. Faster (160–185) is a series identity choice (Sonic), not a kart-racer norm. Slow outliers (~98) are felt in 2.
- **Title and menu themes match the race tempo or sit just under it** (MK8: 140). Lobby or hub music is calmer (DKR hub: 106–121).
- **Results music is short, bright and in major.** It often comes in winning and losing versions (MK64: 160 BPM, C major, plus a 5th–8th variant; MK8 swaps the melody to organ for lower places).
- **Keys are bright and major-leaning.** Mixolydian (major with a flat 7th) is everywhere in Mario Kart's circuit and title music. Minor or pentatonic minor marks dark or exotic places (castles, a dragon palace, factories). Courses often modulate up during the loop, usually a minor third.
- **4/4 throughout.** The only exceptions are 2/2 or 2/4 notations of the same feel.
- **Genre is jazz fusion and funk for Mario Kart** (live band since MK8: guitar, bass, drums, horns, sax solos). Fantastical courses lean on synths. **Instruments follow the environment**: erhu for a dragon palace, toy sounds and violin for a candy canyon, banjo for a swamp. [1][3][4][5][13][14]
- **Form: one loop for laps 1–2, then a final-lap version.** Through-composed single-lap courses are the exception (Mount Wario: four sections triggered by map position, rising from relaxed to tense to a peak finale). [13][15]

## How the music reacts to the race

| Behaviour         | Game(s)                                         | What happens                                                                                                                                         | Src            |
| ----------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Final-lap lift    | Super Mario Kart onwards; MK8; MK World         | Separate final-lap cue (SNES). Since then the same loop plays faster and modulated up, about a semitone (MK World). A fanfare marks the lap.         | 9, 13, 14, 16  |
| Lift on every lap | MK8 Baby Park (7 laps)                          | Tempo up and key up a semitone each lap: F, F♯, G … B                                                                                                | 17             |
| Grander final lap | MK World Rainbow Road                           | A different, bigger arrangement rather than a speed-up                                                                                               | 7              |
| First-place layer | MK7, MK8, MK8 Deluxe                            | A looping drum-kit layer joins when you lead **at top speed**, and drops when you don't                                                              | 2, 4, 5, 9, 13 |
| Power-up takeover | CTR (Aku Aku / Uka Uka mask), Mario Kart (Star) | Invincibility interrupts the course music with its own short theme                                                                                   | 18             |
| State effects     | MK8                                             | Lightning raises the music's pitch. Some courses switch arrangement by zone (underwater, a thundercloud), hiding the crossfade under a sound effect. | 13, 19         |
| Multiplayer       | MK8                                             | The music follows the local leader (final lap, first place)                                                                                          | 13             |
| Replays           | MK8                                             | SFX can be turned off to hear the music                                                                                                              | 19             |

## What slipstream does with it

| Piece             | Use               | BPM (final lap) | Key / mode                  | Feel and instruments                                                                                                        |
| ----------------- | ----------------- | --------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Open Road**     | Title             | 124             | D♭ major, Mixolydian colour | Laid-back fusion-funk: swung 16th hats, round bass, soft square lead, pad                                                   |
| Open Road (lobby) | Online lobby      | 124             | D♭                          | Same groove with the lead taken out: pad and keys over drums and bass                                                       |
| **Green Flag**    | Race: meadow      | 144 (152)       | G major → A♭                | Bright circuit pop-fusion: square lead, plucked bass, straight four-on-the-floor                                            |
| **Red Mesa**      | Race: canyon      | 136 (144)       | E Dorian → F                | Minor-pentatonic twang: echoing saw lead, toms and shaker, swung "trot"                                                     |
| **Powder Run**    | Race: alpine      | 152 (161)       | B♭ Lydian → B               | Sparkly and quick: flute-like lead, bell arpeggios, brushed snare                                                           |
| **Salt Spray**    | Race: coast       | 132 (140)       | A major → B♭                | Latin lilt: syncopated lead, marimba, surdo kick, clave and shaker                                                          |
| **Pit Lane**      | Results loop      | 100             | F major                     | Calm: pad, soft keys and brushes                                                                                            |
| Finish sting      | Crossing the line | n/a             | C (fits the finish jingle)  | A drum hit and a held chord under the existing finish SFX: bright for a podium, softer below it. Then Pit Lane, a fourth up |

Design conclusions:

1. **Tempos sit in the genre's core range**, one per environment so each track has its own pace. The title is a little calmer than the races, and the results calmer still.
2. **The modes carry the environments**, as the genre does: Mixolydian and major for the title and the meadow, Dorian and pentatonic minor for the canyon, Lydian sparkle for the snow, major with Latin syncopation for the coast.
3. **Form:** a 2-bar intro, then a 32-bar loop (A 8, B 8, A 8, C 8, with C a breakdown that drops the lead). At these tempos one loop runs 50–60 s, so a 3-lap race hears it about twice and never the same 8 bars twice in a row.
4. **Final lap:** the documented convention, made up of three parts. At the next bar line the tempo rises about 6% and the key goes up a semitone, after a one-bar snare fill. An extra drum layer joins (a crash at the change and each phrase, an extra kick, offbeat hats). The existing final-lap SFX fanfare announces it, and the music ducks under that fanfare.
5. **Layers:** a _front_ layer (shaker and ride) while you lead, after the first-place drum layer. A _boost_ layer (open hats and bright octave stabs) while you boost, a short state layer in the spirit of the star and mask takeovers, but additive so it never hides the course theme.
6. **Mix:** music sits under the engines and SFX (measured in a race at the default settings: about 8 dB RMS under the Faust mix; the six pieces are trimmed to within 1 dB of each other). It has its own bus, ducks briefly on boost hits, impacts and the lap fanfare, and goes muffled (low-passed and quieter) on the pause menu. There is a separate **Music** volume setting, scaled by the master volume.
7. **Silence on the grid:** music starts at GO, so the countdown beeps stay clear, as in the genre.

## Implementation

- `src/client/audio/sequencer.ts`: `StepClock` maps 16th-note steps to AudioContext times. Tempo changes re-anchor at a bar line, and steps missed in a stall are dropped instead of burst late. Unit-tested in `test/music.test.ts`.
- `src/client/audio/pattern.ts`: the text pattern language (lead in semitones, bass as chord tones, arpeggio indexes, drum grids, one chord per bar), compiled once into per-step event lists.
- `src/client/audio/songs.ts`: the six pieces and the shared race layers.
- `src/client/audio/music.ts`: the player. Its own Web Audio bus runs beside either SFX backend, because the Faust DSP's fixed voice pools are kept for SFX. A 50 ms timer, plus every frame, schedules about 0.3 s ahead on the audio clock. A note is one oscillator (two for bells and marimba), and drums use a shared noise buffer through per-kit filters. That comes to about 40 sources per second, with no scheduling at all when the music is muted.
- `main.ts` derives a `MusicState` (cue, environment, final lap, boost, leading, level) from the mode and race state each frame. `GameAudio.finish` plays the sting. Music is client-only presentation and never touches `src/sim`.

## Sources

1. Super Mario Wiki, "Mario Kart 8 Title Screen": https://www.mariowiki.com/Mario_Kart_8_Title_Screen
2. Super Mario Wiki, "Mario Kart Stadium (theme)": https://www.mariowiki.com/Mario_Kart_Stadium_(theme)
3. Super Mario Wiki theme infoboxes (Mario Circuit MK8, Bowser's Castle MK8, Battle Stadium), via https://www.mariowiki.com/Category:Mario_Kart_8_Deluxe_music
4. Super Mario Wiki, "Sweet Sweet Canyon (theme)": https://www.mariowiki.com/Sweet_Sweet_Canyon_(theme)
5. Super Mario Wiki, "Dragon Driftway (theme)": https://www.mariowiki.com/Dragon_Palace_(theme)
6. Super Mario Wiki, "Rainbow Road (Mario Kart 8 theme)": https://www.mariowiki.com/Rainbow_Road_(Mario_Kart_8_theme)
7. Super Mario Wiki, "Rainbow Road (Mario Kart World theme)": https://www.mariowiki.com/Rainbow_Road_(Mario_Kart_World_theme)
8. Hooktheory TheoryTabs (crowd-sourced tempo/key/metre only): Mario Kart World and Mario Kart Wii entries, e.g. https://www.hooktheory.com/theorytab/view/nintendo/coconut-mall---mario-kart-wii, https://www.hooktheory.com/theorytab/view/nintendo/crown-city---mario-kart-world
9. Super Mario Wiki, "Mario Circuit (Super Mario Kart theme)": https://www.mariowiki.com/Mario_Circuit_(Super_Mario_Kart_theme), and "Super Mario Kart (Nintendo Music)" (separate final-lap tracks): https://www.mariowiki.com/Super_Mario_Kart_(Nintendo_Music)
10. Super Mario Wiki, "Results (1st – 4th Place)" and "Results (5th – 8th Place)": https://www.mariowiki.com/Results_(1st_–_4th_Place), https://www.mariowiki.com/Results_(5th_–_8th_Place)
11. Hooktheory TheoryTabs, Diddy Kong Racing (tempo/key/metre only), e.g. https://www.hooktheory.com/theorytab/view/nintendo/everfrost-peak---diddy-kong-racing, https://www.hooktheory.com/theorytab/view/nintendo/fossil-canyon---diddy-kong-racing, https://www.hooktheory.com/theorytab/view/david-wise/diddy-kong-racing---lobby-theme
12. Hooktheory TheoryTabs, Team Sonic Racing: https://www.hooktheory.com/theorytab/view/sega/sky-road---team-sonic-racing, https://www.hooktheory.com/theorytab/view/sega/bingo-party---team-sonic-racing
13. Splice, "What makes the audio of Mario Kart 8 so fantastic?": https://splice.com/blog/mario-kart-8-game-audio-fantastic/
14. Ethan Cope, "What genre is Mario Kart music?": https://ethan-cope.github.io/posts/mariokartmusic
15. Kotaku, "How music makes Mario Kart 8's best level even better" (Mount Wario): https://kotaku.com/how-music-makes-mario-kart-8s-best-level-even-better-1626638333
16. Car Throttle, "When you hit last lap in Mario Kart and the music speeds up": https://www.carthrottle.com/posts/when-you-hit-last-lap-mario-kart-and-music-speeds
17. Super Mario Wiki, "Baby Park (theme)": https://www.mariowiki.com/Baby_Park_(theme)
18. Games Atlas, "Aku Aku mask" (CTR: the mask's theme interrupts the track music): https://www.gamesatlas.com/crash-team-racing/weapons/aku-aku-mask, and Super Mario Wiki, "Invincibility BGM": https://mariowiki.com/Invincibility_BGM
19. Kotaku, "The music of Mario Kart 8" (interview with the sound team): https://kotaku.com/the-music-of-mario-kart-8-1592469987
