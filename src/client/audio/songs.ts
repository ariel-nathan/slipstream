/**
 * The soundtrack: original pieces written in the pattern language of
 * pattern.ts. Tempos, modes and instrumentation follow the genre research in
 * docs/music-research.md; every melody, progression and groove here is our
 * own. Offsets are semitones above each song's root.
 */
import type { Environment } from "../../sim/index.ts";
import type { InstSpec, LayerSpec, SongSpec } from "./pattern.ts";

// ---- Instruments ------------------------------------------------------------

const PAD: InstSpec = {
	wave: "sawtooth",
	gain: 0.016,
	attack: 0.35,
	decay: 1.2,
	sustain: 0.75,
	release: 0.5,
	cutoff: 1100,
};

const KEYS: InstSpec = {
	wave: "triangle",
	gain: 0.05,
	attack: 0.004,
	decay: 0.16,
	sustain: 0.2,
	release: 0.08,
	cutoff: 3200,
	partial: { ratio: 4, gain: 0.25, decay: 0.05 },
};

const BELL: InstSpec = {
	wave: "sine",
	gain: 0.045,
	attack: 0.002,
	decay: 0.22,
	sustain: 0,
	release: 0.1,
	cutoff: 9000,
	partial: { ratio: 3.98, gain: 0.45, decay: 0.07 },
	echo: 0.3,
};

const SPARK: InstSpec = {
	wave: "square",
	gain: 0.03,
	attack: 0.003,
	decay: 0.08,
	sustain: 0.1,
	release: 0.05,
	cutoff: 3600,
	echo: 0.2,
};

const PLUCK_BASS: InstSpec = {
	wave: "sawtooth",
	gain: 0.15,
	attack: 0.003,
	decay: 0.12,
	sustain: 0.45,
	release: 0.05,
	cutoff: 720,
	q: 3,
};

const ROUND_BASS: InstSpec = {
	wave: "triangle",
	gain: 0.32,
	attack: 0.004,
	decay: 0.3,
	sustain: 0.7,
	release: 0.06,
	cutoff: 1400,
};

// ---- Race-state layers (shared) ---------------------------------------------

/** Leading the race: shaker and ride, after the genre's first-place drum layer. */
const FRONT: LayerSpec = {
	drums: { shaker: "oxoxoxoxoxoxoxox", ride: "x...x...x...x..." },
};
/** Boosting: open hats and a bright octave arpeggio. */
const BOOST: LayerSpec = {
	drums: { open: "..x...x...x...x." },
	arp: "3 4 5 6 5 4 3 4 3 4 5 6 5 4 5 6",
};
/** Final lap (with the tempo and key lift): a crash each phrase, more kick and hats. */
const FINAL: LayerSpec = {
	drums: {
		crash: `X${".".repeat(63)}`,
		kick: "..........x.....",
		hat: ".o.o.o.o.o.o.o.o",
	},
};
const RACE_LAYERS = { front: FRONT, boost: BOOST, final: FINAL };

// ---- Title: "Open Road" -----------------------------------------------------
// 124 BPM, D-flat major with a Mixolydian flat 7 (bar 2), swung fusion-funk.

const TITLE: SongSpec = {
	name: "title",
	level: 0.85,
	bpm: 124,
	root: 61,
	swing: 0.14,
	shift: { bass: -24, pad: -12, arp: 0, keys: -12 },
	kit: "pop",
	inst: {
		lead: {
			wave: "square",
			gain: 0.05,
			attack: 0.01,
			decay: 0.3,
			sustain: 0.55,
			release: 0.1,
			cutoff: 2000,
			echo: 0.25,
		},
		bass: ROUND_BASS,
		keys: KEYS,
		pad: PAD,
		arp: BELL,
	},
	intro: {
		chords: "0:maj7 0:maj7",
		bass: "R . . r . . 5 . 8 . R . . 7 5 .",
		drums: { kick: "X.....x...x.....", hat: "x.o.x.o.x.o.x.ox" },
	},
	sections: {
		A: {
			chords: "0:maj7 10:add9 5:maj7 7:sus 0:maj7 10:add9 9:m7 7:7",
			lead: "12 - 11 9 - 7 . 4 | 5 7 - 10 - . 12 14 | 16 - 14 12 - 9 . 7 | 9 - 7 - . . 2 4 | 12 - 11 9 - 7 . 4 | 5 7 - 10 - 12 14 17 | 16 - 19 16 - 14 12 - | 11 - 14 - 12 . . .",
			bass: "R . . r . . 5 . 8 . R . . 7 5 .",
			keys: ". . x . . . x - . . x . . x - .",
			pad: true,
			drums: {
				kick: "X.....x...x.....",
				snare: "....X.......X..o",
				hat: "x.o.x.o.x.o.x.ox",
			},
		},
		B: {
			chords: "5:maj7 4:m7 2:m7 7:sus 5:maj7 4:m7 2:m7 7:7",
			lead: "9 - - - 12 - 11 9 | 7 - - - . 4 7 11 | 12 - 14 12 9 - 5 - | 7 - - - - - . . | 9 - - - 12 - 14 16 | 19 - 16 - 14 - 11 - | 14 - 12 - 9 - 12 14 | 17 - 16 - 14 - 11 .",
			bass: "R . . r . . 5 . R . . 8 . 7 5 .",
			keys: "x . . x . . x . . . x . x . . .",
			pad: true,
			drums: {
				kick: "X.....x...x.....",
				snare: "....X.......X..o",
				hat: "x.o.x.o.x.o.x.o.",
				open: "..............x.",
			},
		},
		C: {
			chords: "0:maj7 10:add9 5:maj7 7:sus 0:maj7 10:add9 9:m7 7:7",
			bass: "R . . . . . 5 . R . . . . . 8 .",
			arp: "0 1 2 3 2 1 2 3",
			pad: true,
			drums: {
				kick: "X.......x.......",
				hat: "x...x...x...x...",
				rim: "....x.......x...",
			},
		},
	},
	order: ["A", "B", "A", "C"],
};

// ---- Meadow: "Green Flag" ---------------------------------------------------
// 144 BPM, G major: bright circuit pop-fusion, straight eighths.

const MEADOW: SongSpec = {
	name: "meadow",
	level: 1.12,
	bpm: 144,
	root: 67,
	swing: 0,
	shift: { bass: -24, pad: -12, arp: 0, keys: -12 },
	kit: "pop",
	inst: {
		lead: {
			wave: "square",
			gain: 0.055,
			attack: 0.005,
			decay: 0.2,
			sustain: 0.55,
			release: 0.07,
			cutoff: 2600,
			echo: 0.18,
		},
		bass: PLUCK_BASS,
		keys: KEYS,
		pad: PAD,
		arp: SPARK,
	},
	intro: {
		chords: "0:maj 7:maj",
		bass: "R . r . 5 . R . R . 8 . 5 . 3 .",
		drums: { kick: "X...x...X...x...", hat: "o.x.o.x.o.x.o.x." },
	},
	sections: {
		A: {
			chords: "0:maj 4:m 5:maj 7:maj 0:maj 4:m 2:m7 7:7",
			lead: "7 . 7 9 11 . 7 . | 11 . 12 11 7 . 4 . | 5 . 9 12 14 . 12 9 | 11 - - . 7 9 11 12 | 14 . 14 12 11 . 7 . | 11 . 12 14 16 . 14 . | 12 . 9 . 5 . 9 12 | 11 - 9 - 7 - - .",
			bass: "R . r . 5 . R . R . 8 . 5 . 3 .",
			keys: ". . x . . . x . . . x . . . x .",
			drums: {
				kick: "X...x...X...x...",
				snare: "....X.......X...",
				hat: "o.x.o.x.o.x.o.x.",
			},
		},
		B: {
			chords: "5:maj7 7:maj 4:m7 9:m 2:m7 7:maj 0:maj 7:sus",
			lead: "16 - - 14 12 - - . | 14 - - 12 11 - 9 . | 11 - 7 - 11 - 14 . | 16 - - - 19 - 16 - | 12 - - 14 16 - 12 . | 14 - - 16 18 - 14 . | 19 - - - 14 - 11 - | 12 - 11 - 9 - 7 .",
			bass: "R . R . 5 . R 8 . R . R 5 . 3 .",
			keys: "x . . x . . x . . x . . x . x .",
			pad: true,
			drums: {
				kick: "X...x...X...x...",
				snare: "....X.......X.o.",
				hat: "x.x.x.x.x.x.x.x.",
				open: "..............x.",
			},
		},
		C: {
			chords: "0:maj 4:m 5:maj 7:maj 0:maj 4:m 2:m7 7:7",
			bass: "R . . . R . . . R . . . 5 . . .",
			arp: "0 1 2 3 4 3 2 1",
			pad: true,
			drums: {
				kick: "X.......X.......",
				snare: "....x.......x...",
				hat: "o.o.o.o.o.o.o.o.",
			},
		},
	},
	order: ["A", "B", "A", "C"],
	layers: RACE_LAYERS,
};

// ---- Canyon: "Red Mesa" -----------------------------------------------------
// 136 BPM, E Dorian / minor pentatonic: echoing twang over toms, swung trot.

const CANYON: SongSpec = {
	name: "canyon",
	bpm: 136,
	root: 64,
	swing: 0.22,
	shift: { bass: -24, pad: -12, arp: 0, keys: -12 },
	kit: "tom",
	inst: {
		lead: {
			wave: "sawtooth",
			gain: 0.045,
			attack: 0.006,
			decay: 0.3,
			sustain: 0.45,
			release: 0.12,
			cutoff: 1900,
			q: 2,
			echo: 0.4,
		},
		bass: { ...PLUCK_BASS, wave: "square", cutoff: 600, gain: 0.12 },
		keys: KEYS,
		pad: PAD,
		arp: { ...KEYS, echo: 0.35 },
	},
	intro: {
		chords: "0:m7 0:m7",
		bass: "R . . R . . R . 5 . . 7 . . 8 .",
		drums: { tom: "...x..x....x.xx.", shaker: "xoxoxoxoxoxoxoxo" },
	},
	sections: {
		A: {
			chords: "0:m7 0:m7 10:maj 5:maj 0:m7 0:m7 3:maj 10:maj",
			lead: "12 . . 10 12 . 15 . | 12 - 10 7 - . 5 7 | 10 . . 12 14 . 10 . | 9 - 7 5 - - . . | 12 . . 10 12 . 15 17 | 19 - 17 15 - 12 . 10 | 15 - 14 - 10 . 7 . | 14 - 12 - 10 - - .",
			bass: "R . . R . . R . 5 . . 7 . . 8 .",
			drums: {
				kick: "X.....x...X.....",
				snare: "....X.......X...",
				tom: "...x..x....x.xx.",
				shaker: "xoxoxoxoxoxoxoxo",
			},
		},
		B: {
			chords: "8:maj7 10:maj 0:m7 0:m7 8:maj7 10:maj 5:7 7:7",
			lead: "19 - - - 17 - 15 - | 17 - - - 14 - - . | 15 - 12 - 10 - 12 - | 7 - - - - - . . | 19 - - - 22 - 19 - | 17 - - 14 17 - 19 - | 21 - 17 - 15 - 12 . | 11 - - - 14 - 11 .",
			bass: "R . . R . . R . R . . 5 . . 8 .",
			pad: true,
			drums: {
				kick: "X.....x...X.....",
				snare: "....X.......X..o",
				tom: "...x..x....x.xx.",
				open: "..x...x...x...x.",
			},
		},
		C: {
			chords: "0:m7 0:m7 10:maj 5:maj 0:m7 0:m7 3:maj 10:maj",
			bass: "R . . . . . R . . . . . 5 . . .",
			arp: "0 2 1 3 0 2 1 3",
			keys: "x . . . . . x . . . x . . . . .",
			drums: {
				kick: "X.......X.......",
				tom: "x..x..x.x..x..x.",
				shaker: "xoxoxoxoxoxoxoxo",
			},
		},
	},
	order: ["A", "B", "A", "C"],
	layers: RACE_LAYERS,
};

// ---- Alpine: "Powder Run" ---------------------------------------------------
// 152 BPM, B-flat Lydian (the raised 4th on the II chord): flute and bells.

const ALPINE: SongSpec = {
	name: "alpine",
	bpm: 152,
	root: 70,
	swing: 0,
	shift: { bass: -24, pad: -12, arp: 0, keys: -12 },
	kit: "brush",
	inst: {
		lead: {
			wave: "triangle",
			gain: 0.1,
			attack: 0.02,
			decay: 0.4,
			sustain: 0.75,
			release: 0.12,
			cutoff: 5000,
			partial: { ratio: 2, gain: 0.2, decay: 0.25 },
			echo: 0.25,
		},
		bass: { ...PLUCK_BASS, wave: "square", cutoff: 650, gain: 0.11 },
		keys: KEYS,
		pad: PAD,
		arp: BELL,
	},
	intro: {
		chords: "0:maj 2:maj",
		bass: "R . R . 5 . R . R . 8 . 5 . R .",
		drums: { kick: "X.......x.x.....", hat: "xoxoxoxoxoxoxoxo" },
	},
	sections: {
		A: {
			chords: "0:maj 2:maj 0:maj 2:maj 9:m7 4:m7 5:maj7 7:sus",
			lead: "4 . 7 12 - 11 7 . | 6 - 9 - 14 . 12 . | 11 . 12 14 - 12 11 7 | 9 - - - 6 . 2 . | 9 . 12 . 16 - 14 12 | 11 - 7 . 4 . 7 11 | 16 - 14 - 12 - 9 . | 12 - - - 14 - - .",
			bass: "R . R . 5 . R . R . 8 . 5 . R .",
			pad: true,
			drums: {
				kick: "X.......x.x.....",
				snare: "....x.......x...",
				hat: "xoxoxoxoxoxoxoxo",
			},
		},
		B: {
			chords: "5:maj7 7:maj 9:m7 4:m7 5:maj7 7:maj 2:maj 7:7",
			lead: "12 - - 14 16 - - . | 14 - 11 - 7 - 11 . | 16 - - - 19 - 16 . | 14 - - - 11 - - . | 12 - 16 - 19 - 21 . | 19 - - - 14 - 11 . | 18 - - - 21 - 18 . | 17 - 14 - 11 - 7 .",
			bass: "R . R . 5 . R . R . 8 . 5 . 3 .",
			arp: "4 . 3 . 2 . 3 .",
			drums: {
				kick: "X...x...X...x...",
				snare: "....X.......X..o",
				hat: "xoxoxoxoxoxoxoxo",
				open: "..............x.",
			},
		},
		C: {
			chords: "0:maj 2:maj 0:maj 2:maj 9:m7 4:m7 5:maj7 7:sus",
			bass: "R . . . . . . . 5 . . . . . . .",
			arp: "0 1 2 3 4 3 2 1",
			pad: true,
			drums: {
				kick: "X...............",
				snare: "........x.......",
				hat: "x.x.x.x.x.x.x.x.",
			},
		},
	},
	order: ["A", "B", "A", "C"],
	layers: RACE_LAYERS,
};

// ---- Coast: "Salt Spray" ----------------------------------------------------
// 132 BPM, A major with a Latin lilt: syncopated lead, marimba, surdo, clave.

const MARIMBA: InstSpec = {
	wave: "sine",
	gain: 0.08,
	attack: 0.002,
	decay: 0.12,
	sustain: 0,
	release: 0.06,
	cutoff: 8000,
	partial: { ratio: 4, gain: 0.3, decay: 0.03 },
};

const COAST: SongSpec = {
	name: "coast",
	level: 0.68,
	bpm: 132,
	root: 69,
	swing: 0.08,
	shift: { bass: -24, pad: -12, arp: 0, keys: -12 },
	kit: "latin",
	inst: {
		lead: {
			wave: "square",
			gain: 0.05,
			attack: 0.004,
			decay: 0.16,
			sustain: 0.35,
			release: 0.08,
			cutoff: 1900,
			echo: 0.28,
		},
		bass: ROUND_BASS,
		keys: KEYS,
		pad: PAD,
		arp: MARIMBA,
	},
	intro: {
		chords: "0:maj7 2:m7",
		bass: "R . . 5 R . . 5 R . . 5 R . 8 5",
		drums: {
			kick: "X..x..x.X..x..x.",
			shaker: "xoxoxoxoxoxoxoxo",
			rim: "x..x..x...x.x...",
		},
	},
	sections: {
		A: {
			chords: "0:maj7 2:m7 4:m7 5:maj7 0:maj7 2:m7 9:m7 7:7",
			lead: "11 . . 9 . . 7 . 4 . . . 7 . 9 . | 12 . . 9 . . 5 . 2 . . . 5 . 9 . | 11 . . 14 . . 11 . 7 . . . 4 . . . | 9 . . 12 . . 16 . 14 - - - 12 . . . | 11 . . 9 . . 7 . 4 . . . 7 . 9 . | 12 . . 14 . . 16 . 17 . . . 16 . 14 . | 16 . . 12 . . 9 . 12 . . . 16 . . . | 14 . . 11 . . 7 . 11 - - - . . . .",
			bass: "R . . 5 R . . 5 R . . 5 R . 8 5",
			drums: {
				kick: "X..x..x.X..x..x.",
				snare: "........X.......",
				shaker: "xoxoxoxoxoxoxoxo",
				rim: "x..x..x...x.x...",
			},
		},
		B: {
			chords: "5:maj7 4:m7 9:m7 9:m7 2:m7 7:7 0:maj7 7:sus",
			lead: "16 - - 14 12 - 9 - | 11 - - 14 16 - - . | 16 - 19 - 16 - 12 - | 9 - - - . . 12 14 | 17 - 14 - 12 - 9 - | 14 - 11 - 7 - 11 14 | 16 - - - 11 - - . | 12 - 14 - 12 - 9 .",
			bass: "R . . 5 R . . 5 R . . 5 R . 8 5",
			arp: "0 . . 2 . . 1 . 3 . . 2 . . 1 .",
			pad: true,
			drums: {
				kick: "X..x..x.X..x..x.",
				snare: "....X.......X...",
				shaker: "xoxoxoxoxoxoxoxo",
				open: "..x...x...x...x.",
			},
		},
		C: {
			chords: "0:maj7 2:m7 4:m7 5:maj7 0:maj7 2:m7 9:m7 7:7",
			bass: "R . . 5 . . . . R . . 5 . . . .",
			arp: "0 . 2 1 . 3 2 . 0 . 2 1 . 3 2 .",
			pad: true,
			drums: {
				kick: "X..x....X..x....",
				shaker: "xoxoxoxoxoxoxoxo",
				rim: "x..x..x...x.x...",
			},
		},
	},
	order: ["A", "B", "A", "C"],
	layers: RACE_LAYERS,
};

// ---- Skyway: "Night Ribbon" -------------------------------------------------
// 150 BPM, E minor (Aeolian, lifting to the relative major in B): driving
// square lead and a sparkling arpeggio over four-on-the-floor, for the long
// glowing sweeps high above the city lights.

const SKYWAY: SongSpec = {
	name: "skyway",
	level: 1.0,
	bpm: 150,
	root: 64,
	swing: 0,
	shift: { bass: -24, pad: -12, arp: 12, keys: -12 },
	kit: "pop",
	inst: {
		lead: {
			wave: "square",
			gain: 0.05,
			attack: 0.004,
			decay: 0.18,
			sustain: 0.5,
			release: 0.1,
			cutoff: 2800,
			echo: 0.3,
		},
		bass: PLUCK_BASS,
		keys: BELL,
		pad: PAD,
		arp: SPARK,
	},
	intro: {
		chords: "0:m9 8:maj7",
		bass: "R . R . r . R . R . 5 . r . 5 .",
		arp: "0 1 2 3 2 1 2 3",
		pad: true,
		drums: { kick: "X...x...X...x...", hat: "..x...x...x...x." },
	},
	sections: {
		A: {
			chords: "0:m9 8:maj7 3:maj7 10:add9 0:m9 8:maj7 5:m7 7:sus",
			lead: "7 . 10 12 14 - 12 10 | 12 - 15 - 19 - 15 12 | 14 - 10 . 7 . 10 14 | 17 - - - 14 . 12 10 | 7 . 10 12 15 - 14 12 | 15 - 19 - 20 - 19 15 | 17 - 15 - 12 - 8 10 | 12 - - - 14 - - .",
			bass: "R . R . r . R . R . 5 . r . 5 .",
			arp: "0 1 2 3 2 1 2 3",
			drums: {
				kick: "X...x...X...x...",
				snare: "....X.......X...",
				hat: "..x...x...x...x.",
			},
		},
		B: {
			chords: "8:maj7 10:add9 0:m9 0:m9 8:maj7 10:add9 3:maj7 7:sus",
			lead: "19 - - - 17 - 15 - | 17 - - 14 - - 10 . | 15 - 14 - 12 - 10 - | 7 - - - - - . . | 19 - - - 22 - 19 - | 17 - - 22 - - 26 . | 26 - 22 - 19 - 15 - | 19 - - - 17 - - .",
			bass: "R . R 8 . R . R 5 . R . 5 . 8 .",
			arp: "0 2 1 3 0 2 1 3",
			keys: "x . . . x . . . x . . . x . x .",
			pad: true,
			drums: {
				kick: "X...x...X...x...",
				snare: "....X.......X.o.",
				hat: "x.x.x.x.x.x.x.x.",
				open: "..............x.",
			},
		},
		C: {
			chords: "0:m9 8:maj7 3:maj7 10:add9 0:m9 8:maj7 5:m7 7:sus",
			bass: "R . . . R . . . R . . . 5 . . .",
			arp: "0 1 2 3 4 3 2 1",
			pad: true,
			drums: {
				kick: "X.......X.......",
				hat: "..x...x...x...x.",
			},
		},
	},
	order: ["A", "B", "A", "C"],
	layers: RACE_LAYERS,
};

// ---- City: "Old Town Shuffle" -----------------------------------------------
// 128 BPM, C minor (Dorian, with F7): swung street funk, syncopated brassy
// lead, keyboard stabs and a busy rim, for the corner-to-corner sprints.

const CITY: SongSpec = {
	name: "city",
	level: 0.85,
	bpm: 128,
	root: 60,
	swing: 0.14,
	shift: { bass: -24, pad: -12, arp: 12, keys: 0 },
	kit: "pop",
	inst: {
		lead: {
			wave: "sawtooth",
			gain: 0.04,
			attack: 0.01,
			decay: 0.2,
			sustain: 0.55,
			release: 0.08,
			cutoff: 1700,
			q: 2,
			echo: 0.12,
		},
		bass: ROUND_BASS,
		keys: KEYS,
		pad: PAD,
		arp: BELL,
	},
	intro: {
		chords: "0:m7 5:7",
		bass: "R . . r . . R . . r R . 5 . 7 .",
		keys: ". . x . . x . . . . x . . x . .",
		drums: {
			kick: "X.....x...X.....",
			rim: "....x.......x..x",
			hat: "x.x.x.x.x.x.x.x.",
		},
	},
	sections: {
		A: {
			chords: "0:m7 5:7 0:m7 5:7 3:maj7 2:m7 0:m7 7:7",
			lead: "12 . 10 . 7 . . 10 . 12 . . 15 . 12 . | 9 . . 12 . 9 . 5 . . 3 . 5 . . . | 12 . 10 . 7 . . 10 . 12 . . 15 . 17 . | 15 - - 12 . . 9 . 12 . . . . . . . | 14 . . 10 . 7 . 10 . 14 . . 17 . 14 . | 12 . . 9 . 5 . 9 . 12 . . 14 . 12 . | 10 . 7 . 3 . 7 . 10 . 12 . 15 . . . | 14 - - 11 . . 7 . 11 - - - . . . .",
			bass: "R . . r . . R . . r R . 5 . 7 .",
			keys: ". . x . . x . . . . x . . x . .",
			drums: {
				kick: "X.....x...X.....",
				snare: "....X.......X...",
				hat: "x.x.x.x.x.x.x.x.",
				rim: "..............x.",
			},
		},
		B: {
			chords: "3:maj7 5:7 0:m7 0:m7 3:maj7 5:7 7:sus 7:7",
			lead: "15 - - 14 - 10 - . | 12 - 15 - 17 - 15 . | 15 - 12 - 10 - 7 - | 10 - - - . . 12 14 | 15 - - 17 - 19 - . | 17 - 15 - 12 - 9 . | 12 - - - 14 - - . | 11 - 14 - 17 - . .",
			bass: "R . . 5 . . R . 8 . . 5 . R . .",
			keys: ". . x . . . x . . . x . . . x .",
			pad: true,
			drums: {
				kick: "X.....x...X.....",
				snare: "....X.......X...",
				hat: "x.x.x.x.x.x.x.x.",
				open: "......x.......x.",
			},
		},
		C: {
			chords: "0:m7 5:7 0:m7 5:7 3:maj7 2:m7 0:m7 7:7",
			bass: "R . . r . . R . . r R . 5 . 7 .",
			arp: "0 . 2 . 1 . 3 . 2 . 0 . 3 . 1 .",
			drums: {
				kick: "X.....x...X.....",
				rim: "....x.......x..x",
				hat: "x.x.x.x.x.x.x.x.",
			},
		},
	},
	order: ["A", "B", "A", "C"],
	layers: RACE_LAYERS,
};

// ---- Results: "Pit Lane" ----------------------------------------------------
// 100 BPM, F major: calm keys and brushes after the finish sting (in C).

const RESULTS: SongSpec = {
	name: "results",
	bpm: 100,
	root: 65,
	swing: 0.18,
	shift: { bass: -24, pad: -12, arp: 0, keys: -12 },
	kit: "brush",
	inst: {
		lead: {
			wave: "triangle",
			gain: 0.075,
			attack: 0.01,
			decay: 0.5,
			sustain: 0.4,
			release: 0.25,
			cutoff: 3000,
			partial: { ratio: 4, gain: 0.15, decay: 0.08 },
			echo: 0.3,
		},
		bass: ROUND_BASS,
		keys: KEYS,
		pad: PAD,
		arp: BELL,
	},
	intro: {
		chords: "0:maj7",
		pad: true,
		drums: {},
	},
	sections: {
		A: {
			chords: "0:maj7 9:m7 2:m7 7:sus 0:maj7 9:m7 2:m7 7:7",
			lead: "12 - - - 9 - 7 - | 4 - - - - - . . | 5 - 9 - 12 - 14 - | 12 - - - - - . . | 16 - - - 14 - 12 - | 9 - - - 12 - - . | 14 - 12 - 9 - 5 - | 7 - - - - - . .",
			bass: "R . . . . . 5 . R . . . 8 . . .",
			pad: true,
			drums: {
				kick: "X.......x.......",
				snare: "....o.......o...",
				hat: "o.o.o.o.o.o.o.o.",
			},
		},
		B: {
			chords: "0:maj7 9:m7 2:m7 7:sus 0:maj7 9:m7 2:m7 7:7",
			bass: "R . . . . . 5 . R . . . 8 . . .",
			keys: "x . . . x . . . . . x . . . . .",
			pad: true,
			drums: {
				kick: "X.......x.......",
				snare: "....o.......o...",
				hat: "o.o.o.o.o.o.o.o.",
			},
		},
	},
	order: ["A", "B"],
};

export const SONGS = { title: TITLE, results: RESULTS } as const;

/** The race piece for each environment. */
export const RACE_SONGS: Record<Environment, SongSpec> = {
	meadow: MEADOW,
	canyon: CANYON,
	alpine: ALPINE,
	coast: COAST,
	skyway: SKYWAY,
	city: CITY,
};

/** Every song, for the tests and the scheduler's lookup by name. */
export const ALL_SONGS: SongSpec[] = [
	TITLE,
	RESULTS,
	MEADOW,
	CANYON,
	ALPINE,
	COAST,
	SKYWAY,
	CITY,
];
