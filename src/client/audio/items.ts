/**
 * Item one-shots, written against the shared Synth so the Faust worklet
 * (voice pools in game.dsp) and the node graph play the same thing. Airy and
 * short on purpose: the race mix stays the engines and tyres.
 */
import type { Synth } from "./score.ts";

export type ItemSound =
	| "roll"
	| "gust-ready"
	| "eddy-ready"
	| "tailwind-ready"
	| "gust"
	| "eddy"
	| "tailwind"
	| "hit"
	| "pop";

/** `gain` scales the whole sound (distance for other karts' events). */
export function itemSound(
	s: Synth,
	kind: ItemSound,
	gain = 1,
	calm = false,
): void {
	const t = s.now;
	const g = gain * (calm ? 0.65 : 1);
	switch (kind) {
		case "roll":
			// Soft ticks that slow down, like a dial settling.
			for (let i = 0; i < 5; i++) {
				const at = t + 0.07 * i + 0.012 * i * i;
				s.tone(1250 + 90 * i, at, 0.045, "sine", 0.028 * g);
			}
			return;
		case "gust-ready":
			s.tone(1175, t, 0.12, "triangle", 0.05 * g);
			s.tone(1568, t + 0.06, 0.22, "sine", 0.05 * g);
			return;
		case "eddy-ready":
			s.tone(784, t, 0.14, "triangle", 0.055 * g);
			s.tone(1047, t + 0.07, 0.24, "triangle", 0.05 * g);
			return;
		case "tailwind-ready":
			s.tone(988, t, 0.12, "triangle", 0.05 * g);
			s.tone(1480, t + 0.05, 0.24, "sine", 0.05 * g);
			return;
		case "gust":
			// A rising puff of air with a faint whistle in it.
			s.noise(t, 0.34, "bandpass", 700, 3200, 0.16 * g, 1.6, true, 0.01);
			s.tone(560, t, 0.22, "sine", 0.04 * g, 1250, true, 0.01);
			return;
		case "eddy":
			// A low, round bloop as the whirl settles on the road.
			s.tone(330, t, 0.32, "triangle", 0.09 * g, 165, true, 0.006);
			s.tone(495, t + 0.05, 0.22, "sine", 0.03 * g, 250, true);
			s.noise(t, 0.3, "lowpass", 1400, 300, 0.09 * g, 1, true, 0.01);
			return;
		case "tailwind":
			// Air layer on top of the boost hit the backend plays anyway.
			s.noise(t, 0.4, "highpass", 1800, 6000, 0.08 * g, 0.8, true, 0.02);
			s.tone(660, t, 0.3, "sine", 0.035 * g, 1320, true, 0.01);
			return;
		case "hit":
			// A dizzy, falling wobble (the impact frame adds the thwack).
			s.tone(560, t, 0.5, "triangle", 0.07 * g, 190, true, 0.004);
			s.tone(420, t + 0.08, 0.45, "triangle", 0.05 * g, 150, true);
			s.noise(t, 0.36, "bandpass", 1800, 380, 0.13 * g, 1.2, true, 0.004);
			return;
		case "pop":
			s.noise(t, 0.12, "bandpass", 2400, 900, 0.1 * g, 1.4, true, 0.002);
			s.tone(900, t, 0.1, "sine", 0.03 * g, 560, true);
			return;
	}
}
