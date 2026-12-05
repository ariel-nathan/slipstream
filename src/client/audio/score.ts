/**
 * The little melodic and noisy one-shots (countdown, chimes, laps, UI,
 * impact sparkle), written once against a tiny synth interface that both
 * backends implement.
 */

export type Wave = "sine" | "triangle";
export type NoiseFilter = "bandpass" | "highpass" | "lowpass";

export interface Synth {
	/** Context time to schedule "now" at. */
	readonly now: number;
	/** A tone with an exponential decay over `dur`, optionally gliding to endFreq. `world` routes it with the engine mix. */
	tone(
		freq: number,
		at: number,
		dur: number,
		wave: Wave,
		gain: number,
		endFreq?: number,
		world?: boolean,
		attack?: number,
	): void;
	/** A filtered noise burst whose cutoff sweeps f0 -> f1 over `dur`. */
	noise(
		at: number,
		dur: number,
		type: NoiseFilter,
		f0: number,
		f1: number,
		gain: number,
		q?: number,
		world?: boolean,
		attack?: number,
	): void;
}

/** Notes with a soft octave partial, `step` seconds apart. */
export function arp(
	s: Synth,
	notes: number[],
	step: number,
	dur: number,
	gain: number,
	wave: Wave = "triangle",
	world = false,
) {
	const t = s.now;
	notes.forEach((n, i) => {
		s.tone(n, t + i * step, dur, wave, gain, undefined, world);
		s.tone(
			n * 2,
			t + i * step,
			dur * 0.6,
			"sine",
			gain * 0.25,
			undefined,
			world,
		);
	});
}

export function countdownBeep(s: Synth) {
	s.tone(660, s.now, 0.24, "triangle", 0.11);
	s.tone(1320, s.now, 0.14, "sine", 0.035);
}

export function goTone(s: Synth) {
	const t = s.now;
	s.tone(1320, t, 0.6, "sine", 0.06);
	s.tone(990, t, 0.7, "triangle", 0.09);
	s.tone(660, t, 0.6, "triangle", 0.1);
}

/**
 * A drift charge tier was reached: a soft air puff under a warm, low
 * two-note blip. Each tier is a step brighter (higher pair, a little more
 * air, a faint octave on top); calm mode is softer still. No attack clicks.
 */
const TIER_NOTES: [number, number][] = [
	[440, 587.3],
	[440, 587.3],
	[493.9, 659.3],
	[587.3, 784],
];

export function chime(s: Synth, level: number, calm = false) {
	const t = s.now;
	const tier = Math.max(1, Math.min(3, level));
	const [a, b] = TIER_NOTES[tier] as [number, number];
	const k = (calm ? 0.55 : 1) * (0.85 + 0.075 * tier);
	s.noise(
		t,
		0.1,
		"bandpass",
		900 + 350 * tier,
		1500 + 500 * tier,
		0.045 * k,
		0.8,
		true,
		0.015,
	);
	s.tone(a, t, 0.14, "sine", 0.048 * k, undefined, true, 0.006);
	s.tone(b, t + 0.055, 0.2, "sine", 0.045 * k, undefined, true, 0.006);
	s.tone(b * 2, t + 0.055, 0.12, "sine", 0.0055 * tier * k, undefined, true);
}

/** Launch at GO: a bright rising chime, or an engine cough. */
export function startChime(s: Synth, result: "perfect" | "good" | "stall") {
	const t = s.now;
	if (result === "stall") {
		for (let i = 0; i < 3; i++) {
			const at = t + i * 0.11;
			s.tone(70 - i * 8, at, 0.09, "triangle", 0.2, 40);
			s.noise(at, 0.09, "lowpass", 700, 150, 0.18);
		}
		return;
	}
	const notes = result === "perfect" ? [1175, 1568, 2349] : [988, 1319];
	arp(s, notes, 0.045, 0.3, 0.065, "sine");
}

export function lap(s: Synth, final: boolean) {
	if (final) arp(s, [784, 988, 1175, 1568], 0.085, 0.4, 0.09);
	else arp(s, [784, 988, 1175], 0.08, 0.3, 0.08);
}

export function finish(s: Synth, place: number) {
	const notes =
		place <= 3
			? [523, 659, 784, 1047, 784, 1047, 1319]
			: [523, 659, 784, 659, 784];
	const t = s.now;
	notes.forEach((n, i) => {
		const last = i === notes.length - 1;
		s.tone(n, t + i * 0.11, last ? 0.9 : 0.22, "triangle", 0.09);
		s.tone(n / 2, t + i * 0.11, last ? 0.9 : 0.2, "triangle", 0.04);
	});
}

export function click(s: Synth) {
	s.tone(1900, s.now, 0.03, "sine", 0.035);
}

export function confirm(s: Synth) {
	const t = s.now;
	s.tone(880, t, 0.09, "triangle", 0.07);
	s.tone(1320, t + 0.06, 0.14, "triangle", 0.07);
}

export function back(s: Synth) {
	const t = s.now;
	s.tone(990, t, 0.08, "triangle", 0.06);
	s.tone(660, t + 0.05, 0.12, "triangle", 0.06);
}

/**
 * Impact-frame sparkle on top of a boost hit (drift2 / start / drift3), or
 * the bright tail of the finish hit. The body comes from the backend.
 */
export function sparkle(
	s: Synth,
	kind: "drift2" | "drift3" | "start" | "finish",
) {
	const t = s.now;
	if (kind === "drift2" || kind === "start") {
		s.tone(2350, t + 0.01, 0.16, "sine", 0.04, 2800, true);
		s.noise(t, 0.18, "highpass", 6000, 3000, 0.07, 0.7, true, 0.002);
	} else if (kind === "drift3") {
		s.tone(1320, t + 0.01, 0.3, "triangle", 0.045, 1760, true);
		s.tone(2640, t + 0.02, 0.22, "sine", 0.025, 3520, true);
		s.noise(t, 0.3, "highpass", 6500, 2400, 0.1, 0.7, true, 0.002);
	} else {
		s.tone(1320, t + 0.01, 0.22, "triangle", 0.035, 1760, true);
		s.noise(t, 0.3, "highpass", 5000, 2200, 0.08, 1, true);
	}
}
