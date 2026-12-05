# Handling notes: drift

What the classic kart-racer drift does, according to public community write-ups, and how slipstream maps it onto its own model. We emulate mechanics only. No code, data files, names or assets come from any game, and every constant below is our own, in our units (m, m/s, rad/s, 60 Hz).

## What the research says

**Starting a drift.** Hold the drift button to hop. The steer direction during the hop (the first few frames) sets the drift direction, and it stays locked until the drift ends. A drift only starts above roughly half of top speed (Wii: over 55% of base max speed). [1][3][5]

**Steering shapes the arc, it doesn't steer the kart.** During the drift the stick moves the turn between a wide sweep (counter-steer) and a tight arc (steer in). The kart keeps turning into the drift either way. Community notes call a light inward input a "soft" drift (wider line) and a full input a "hard" drift (tighter line). In the reimplementation of the Wii physics, the drift turn is a fixed blend of about 80% eased stick input and 20% locked drift direction, scaled by a per-vehicle drift-tightness stat. [3][5]

**Speed scaling: drift vs normal steering.** Normal steering is at full strength up to about a quarter of top speed. From there it tapers to about half strength at high speed. The drift turn skips that taper, so at racing speed a drift out-turns plain steering by about 2x. At low speed the two are similar. Steering input passes through a per-vehicle "reactivity" ease, so the kart doesn't snap to full lock. [5]

**Outside vs inside drift.** Karts drift "outside": the body swings up to about 45° (per vehicle) away from the direction of travel and settles there, so the entry line is briefly wide before the nose comes in. Some bikes drift "inside": they face along the velocity, with no swing and a tighter, more committed line. [2][3]

**Speed.** A drift keeps its speed. There is no speed loss from drifting itself, unlike the turn scrub when steering normally. [3][5]

**Charge.** Charge is time-based and builds only on the ground (not during the hop's airtime). It charges about 2.5x faster while you steer at least about halfway into the drift (Wii and MK8: 5 vs 2 units per frame). Neutral and counter-steer both charge at the slow rate. At 60 fps that is 0.92 s (steering in) to 2.27 s (otherwise) for the first tier, and about 1.0 to 2.5 s more for the second. MK8 Deluxe has three tiers: blue, orange, then purple. [1][4][6]

**Boost lengths.** Wii first tier: 15 to 48 frames, depending on the vehicle. The second tier lasts 3x as long, and a boost raises top speed by about 20%. MK8 Deluxe, from Nintendo's tutorial: about 0.62 s, 1.67 s and 2.63 s. [1][4]

## How slipstream maps it

| Mechanic             | Genre                                         | slipstream                                                                                                                                                                                                                                                     |
| -------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hop + direction lock | hop, direction from hop steer                 | Drift press hops (`HOP_SPEED`). Steer past 0.3 locks `drift` = ±1. Buffers and coyote windows unchanged.                                                                                                                                                       |
| Arc control          | stick blends wide to tight, always turning in | `driftTurn` −1..1 eases toward the stick at 4/s (`DRIFT_TURN_EASE`). Yaw = `driftYawRate(driftTurn)`: **0.4 / 0.8 / 1.4 rad/s** (wide / neutral / tight).                                                                                                      |
| Keyboard             | analog stick                                  | The ease makes taps analog: one 3-tick tap moves the arc 0.2. Hands off gives the neutral middle arc.                                                                                                                                                          |
| Speed scaling        | drift: none; steering: tapers to ~50%         | Drift: constant rate (eases in below 12 m/s), so arcs widen with speed and on a boost. Steering: `maxYawRate` grip limit, unchanged (−57% from 15 to 30 m/s).                                                                                                  |
| Entry                | hop, then the body swings in                  | The arc starts at the yaw rate the kart already had (wide when going straight) and eases to the stick: neutral after 0.25 s, tight after 0.5 s. Low drift grip lets the nose swing 10–20° inside the velocity. The renderer adds its own visual offset on top. |
| Speed kept           | yes                                           | Only the light slide scrub (`SLIDE_SCRUB`).                                                                                                                                                                                                                    |
| Charge               | ~2.5x faster steering in, ground only         | Rate = 1 + 0.5·`driftTurn` (tight 1.5x, neutral 1x, wide 0.5x), grounded only. Tiers 0.6 / 1.3 / 2.2 neutral-seconds: **0.4 / 0.87 / 1.47 s** steering in, 1.2 / 2.6 / 4.4 s counter-steering.                                                                 |
| Tiers / boost        | 2–3 tiers, ~0.6 / 1.7 / 2.6 s                 | cyan → amber → magenta, 0.5 / 1.0 / 1.6 s (unchanged).                                                                                                                                                                                                         |

We use a linear charge rule instead of the genre's on/off threshold, so analog and keyboard players get the same curve.

### Turn rates and arc radii

Steady arc radius is v / yaw rate.

| Speed          | Old drift wide / neutral / tight | New drift wide / neutral / tight | Normal steering, full lock |
| -------------- | -------------------------------- | -------------------------------- | -------------------------- |
| all ≥ 12 m/s   | 34 / 69 / 103 °/s                | 23 / 46 / 80 °/s                 | —                          |
| 15 m/s         | R 25 / 12.5 / 8.3 m              | R 37.5 / 18.8 / 10.7 m           | 98 °/s, R 8.7 m            |
| 22 m/s         | R 37 / 18 / 12 m                 | R 55 / 27.5 / 15.7 m             | 63 °/s, R 20 m             |
| 30 m/s (top)   | R 50 / 25 / 16.7 m               | R 75 / 37.5 / 21.4 m             | 42 °/s, R 41 m             |
| 40 m/s (boost) | R 67 / 33 / 22 m                 | R 100 / 50 / 28.6 m              | 26 °/s, R 88 m             |

At top speed a neutral drift turns about as hard as full-lock grip steering, and a tight drift turns about twice as hard, which matches the genre's ratio. Our tracks' drift corners have a racing-line radius of about 15–40 m. Neutral fits the middle of that range, and the tightest hairpins need some speed scrubbed first: lift off, or tap the brake (taps of 3 ticks or less keep the drift).

Normal steering was re-checked and left alone. It already tapers like the genre's (strong at low speed, about 42°/s at top speed), and its input slew (`STEER_RATE`, 0.14 s to full lock) plays the role of the genre's reactivity ease.

## Sources

1. Super Mario Wiki, "Mini-Turbo": https://www.mariowiki.com/Mini-Turbo
2. Super Mario Wiki, "Drift": https://www.mariowiki.com/Drift
3. MKW TAS wiki, "Manual drift": https://wiki.mkwtas.com/wiki/Manual_drift
4. MKW TAS wiki, "Miniturbo": https://wiki.mkwtas.com/wiki/Miniturbo
5. Kinoko, a community reimplementation of the Wii kart physics (read for the shape of the mechanics only, not copied): https://github.com/vabold/Kinoko
6. Kotaku, "Everything you didn't know about drifting in Mario Kart" (MK8 Deluxe: a sharper nose charges faster): https://kotaku.com/everything-you-didn-t-know-about-drifting-in-mario-kart-1819196173
