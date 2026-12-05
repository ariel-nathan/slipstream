// slipstream game audio: the whole mix and master bus in one Faust DSP.
// Compiled to WebAssembly at dev/build time (scripts/faust.ts) and run in an
// AudioWorklet (worklet.ts). GameAudio (faust.ts) drives the controls below:
// continuous ones per frame, one-shots by bumping a counter ("trigger").
//
// Library functions used and their licenses: os.osc, os.polyblep_triangle,
// no.noises, de.fdelay, si.smoo, si.smooth, si.onePoleSwitching,
// ba.tau2pole, ba.slidingMin, ba.db2linear (LGPL-2.1+ with the Faust
// exception: generated code is not bound by it); fi.svf, fi.lowpass,
// fi.dcblocker, co.compressor_stereo (STK-4.3, MIT-style).

declare name "slipstream";

import("stdfaust.lib");

SR = ma.SR;
lim(lo, hi) = max(lo) : min(hi);
// Controls: plain sliders, smoothed gains, and one-shot counters.
sm = si.smoo;
// A one-shot fires when its counter changes: a 1-sample pulse.
trig(c) = float(c != c');
// Retriggerable exponential decay, instant peak, -60 dB after t60 seconds.
decay(t60, t) = max(t) ~ *(p) with { p = exp(-6.9 / (max(0.0005, t60) * SR)); };
// The same with a soft attack of about `a` seconds.
env(a, t60, t) = decay(t60, t) : si.smooth(ba.tau2pole(a));
// Glide from f0 toward f1 (reaches f1 after t60).
sweep(f0, f1, t60, t) = f1 + (f0 - f1) * decay(t60, t);
// Cubic soft clip.
sat(x) = y - y * y * y / 3 with { y = lim(-1, 1, x); };
nz(i) = no.noises(24, i);
pan(p) = _ <: *(sqrt(0.5 * (1 - p))), *(sqrt(0.5 * (1 + p)));
// Smooth firing pulse over x in [0, 1).
bump(x) = (x < 1) * y * y with { y = 4 * x * (1 - x); };

// TPT state-variable filter with a Padé tan, for cutoffs swept per sample
// (no transcendental call per sample). Outputs lp, unity-peak bp, hp.
tsvf(fc, q) = tick ~ (_, _) : !, !, _, _, _
with {
	tick(s1, s2, x) = 2 * v1 - s1, 2 * v2 - s2, v2, k * v1, x - k * v1 - v2
	with {
		w = ma.PI * lim(10, 0.45 * SR, fc) / SR;
		g = w * (15 - w * w) / (15 - 6 * w * w);
		k = 1 / q;
		a1 = 1 / (1 + g * (g + k));
		a2 = g * a1;
		a3 = g * a2;
		v3 = x - s2;
		v1 = a1 * s1 + a2 * v3;
		v2 = s2 + a2 * s1 + a3 * v3;
	};
};
tlp(f, q) = tsvf(f, q) : _, !, !;
tbp(f, q) = tsvf(f, q) : !, _, !;

// ---- Mix -------------------------------------------------------------------
vol = hslider("vol", 0.49, 0, 1, 0.0001) : si.smoo;
world = hslider("world", 1, 0, 1, 0.0001) : si.smoo;
calm = hslider("calm", 0, 0, 1, 0.0001);

// ---- Engine: firing pulses -> exhaust pipe waveguide -> muffler ---------------
// Phase, per-cycle jitter and cycle parity of a firing pulse train at f0.
firing(f0, jamt, n) = loop ~ (_, _, _)
with {
	loop(ph, jt, pr) = phn, jtn, prn
	with {
		s = ph + f0 * (1 + jamt * jt) / SR;
		w = s >= 1;
		phn = s - w;
		jtn = select2(w, jt, n);
		prn = select2(w, pr, 1 - pr);
	};
};

rpm = hslider("rpm", 0, 0, 1.3, 0.0001);
load = hslider("load", 0, 0, 1, 0.0001);
surge = hslider("surge", 0, 0, 1, 0.0001);
eng = (hslider("eng", 0, 0, 4, 0.0001) : sm);

playerEngine = muffled + intake : *(drive) : sat : *(eng)
with {
	rpmc = min(1, rpm);
	f0 = (34 + rpm * 50) * (1 + 0.07 * surge);
	fs = firing(f0, 0.035, nz(0));
	ph = fs : _, !, !;
	jt = fs : !, _, !;
	pr = fs : !, !, _;
	// Load narrows the pulse (brighter); off-throttle pulses are soft, with
	// the odd stronger "burble"; alternate cycles differ at low revs (putter).
	wd = 0.42 - 0.2 * load;
	pop = (jt > 0.75) * (1 - load) * 0.7;
	putter = 0.3 * (1 - rpmc);
	amp = (0.55 + 0.45 * load) * (1 + 0.12 * jt + pop) * (1 + putter * (2 * pr - 1));
	pulse = amp * bump(ph / wd) : fi.dcblocker;
	// Exhaust: a pipe resonance (closed at the engine, open at the tail, so
	// odd harmonics of fp) with a lossy, inverting open-end reflection; hot
	// gas under load raises it a little.
	fp = 118 + 22 * load;
	pipe = + ~ (de.fdelay(1024, SR / (2 * fp)) : fi.lowpass(1, 1300 + 900 * load) : *(-0.6));
	// Muffler: a two-stage lowpass that opens with throttle, plus a low body.
	cut = 220 + 420 * rpmc + 680 * load + 650 * surge;
	muffler = _ <: (fi.svf.lp(cut, 0.8) : fi.svf.lp(cut * 1.8, 0.6)), (fi.svf.bp(92, 2.5) : *(0.22)) :> _;
	muffled = pulse : pipe : muffler;
	// Intake: noise breathing between firings.
	intake = nz(1) * bump(ma.frac(ph + 0.5) * 2) : fi.svf.bp(f0 * 7, 1.4) : *(0.25 * load);
	drive = 0.7 + 0.6 * load + 0.3 * surge;
};

// Other karts: the same pulse source, a fixed short pipe, distance lowpass.
bot(i) = pulse : fi.dcblocker : (+ ~ (@(200) : *(-0.5))) : fi.svf.lp(c, 0.7) : *(g) : pan(p)
with {
	f = hslider("bf%i", 40, 10, 200, 0.0001);
	g = (hslider("bg%i", 0, 0, 4, 0.0001) : sm);
	c = hslider("bc%i", 500, 50, 4000, 0.0001);
	p = hslider("bp%i", 0, -1, 1, 0.0001);
	fs = firing(f, 0.03, nz(14 + i));
	pulse = bump((fs : _, !, !) / 0.3) * (1 + 0.1 * (fs : !, _, !));
};
bots = par(i, 3, bot(i)) :> _, _;

// ---- Tyres: stick-slip friction squeal + rubber scrub -----------------------
slip = (hslider("slip", 0, 0, 4, 0.0001) : sm);
sqf = hslider("sqf", 610, 100, 4000, 0.0001);
sqlvl = hslider("sqlvl", 0, 0, 3, 0.0001);
spd = hslider("speed", 0, 0, 60, 0.0001);

// Road roughness: slow random variation of the sliding speed.
rough = nz(2) : fi.lowpass(1, 200) : *(4);

// A tread block's modes (inharmonic) driven by the friction force of the road
// sliding past it. Friction falls with relative speed above 1/b, a negative
// resistance that makes the modes self-oscillate: the squeal. Its pitch is
// the mode frequency, kept nearly steady across charge levels.
squeal = loop ~ lim(-4, 4) : fi.svf.lp(2800, 0.5)
with {
	vb = (0.12 + 0.55 * (slip : min(1))) * (1 + 0.12 * rough);
	fric(d) = d * 20 / (1 + 25 * d * d);
	vib = 1 + 0.012 * os.osc(6.3);
	q = 9 + 0.5 * sqlvl;
	f = sqf * vib;
	modes(x) = tbp(f, q, x) + 0.3 * tbp(f * 2.31, q * 0.8, x) + 0.12 * tbp(f * 3.93, q * 0.6, x);
	loop(v) = fric(vb - v) : modes;
};
scrub = nz(3) : fi.svf.bp(260 + 9 * spd, 0.8) : fi.svf.lp(1400, 0.5) : *(1 + 0.4 * rough);
tyres = squeal * (0.17 + 0.01 * sqlvl) + scrub * 0.75 : *(slip);

// ---- Air -------------------------------------------------------------------
draftv = hslider("draft", 0, 0, 1, 0.0001);
wind = nz(4) : fi.svf.bp(450 + 1000 * draftv, 0.8) : *(0.5 * (draftv : si.smoo));
air = nz(5) : fi.svf.lp(650, 0.5) : *((hslider("air", 0, 0, 4, 0.0001) : sm));

// ---- Boost -----------------------------------------------------------------
bt = (hslider("boost", 0, 0, 10000000, 1) : trig);
bg = hslider("boostg", 0.7, 0, 1.5, 0.0001);
bgate = hslider("boosting", 0, 0, 1, 0.0001);
bduck = hslider("bduck", 0.5, 0, 1, 0.0001);
edge = 1 - 0.65 * calm;

bclick = os.osc(sweep(3000, 900, 0.015, bt)) * env(0.0005, 0.015, bt) * 0.12 * bg * edge;
bcrack = nz(6) : tbp(sweep(4200 - 1600 * calm, 1300, 0.05, bt), 1.1) : *(env(0.0015, 0.05, bt) * 2 * bg * edge);
bthump = os.osc(sweep(100 + 20 * bg, 36, 0.26, bt)) * env(0.002, 0.26, bt) * 0.6 * bg
	+ os.osc(sweep(220, 75, 0.12, bt)) * env(0.002, 0.12, bt) * 0.16 * bg;
bwhoosh = nz(7) : tbp(4500 - 4050 * decay(0.4, bt), 1.4) : *(env(0.03, 0.38, bt) * 2 * bg);
bhit = bclick + bcrack + bthump + bwhoosh;

// Turbulent roar: noise through a comb whose pitch sweeps up on the hit and
// settles (L/R combs detuned for width), plus a formant band and sub rumble.
rgate = bgate : si.onePoleSwitching(0.02, 0.16);
roarLvl = rgate * (0.5 + 0.5 * decay(0.5, bt)) * (3 - 0.6 * calm) * (0.55 + 0.45 * bg);
rfc = 380 + (1 - decay(0.25, bt)) * ((settle - 380) + (peak - settle) * decay(1.2, bt))
with { settle = 850 + 450 * bg; peak = 1700 + 900 * bg; };
comb(n, k) = n : (+ ~ (de.fdelay(512, SR / (rfc * k)) : *(0.55)));
roarSide(n, k) = (comb(n, k) * 0.3 + tbp(rfc * 1.5 * k, 1, n) * 0.7) * roarLvl;
roarSrc(i) = nz(i) : fi.lowpass(1, 4000);
rumble = nz(10) : fi.svf.lp(130, 0.7) : *(rgate * bg * (1.1 + 1.5 * decay(0.3, bt)));
duck = 1 - bduck * env(0.006, 0.25 + 0.2 * bg, bt);

// ---- Hits ------------------------------------------------------------------
itg = (hslider("imp", 0, 0, 10000000, 1) : trig);
ig = hslider("impg", 0.8, 0, 1.5, 0.0001);
ifr = hslider("impf", 150, 40, 400, 0.0001);
impact = os.osc(sweep(2200, 900, 0.02, itg)) * env(0.0005, 0.02, itg) * 0.06 * ig
	+ (nz(11) : tbp(sweep(3200, 900, 0.06, itg), 2) : *(env(0.002, 0.06, itg) * 0.32 * ig))
	+ os.osc(sweep(ifr, 45, 0.12, itg)) * env(0.006, 0.12, itg) * 0.4 * ig;

kt = (hslider("thunk", 0, 0, 10000000, 1) : trig);
ks = hslider("thunks", 0.5, 0, 1, 0.0001);
thunk = os.osc(sweep(130, 42, 0.15, kt)) * env(0.006, 0.15, kt) * (0.18 + 0.4 * ks)
	+ (nz(12) : tlp(sweep(900, 200, 0.09, kt), 1) : *(env(0.024, 0.09, kt) * (0.12 + 0.3 * ks)));

// ---- One-shot voice pools (chimes, UI, sparkle) ------------------------------
// Tone voice: sine..triangle with an optional glide; bus 0 = UI, 1 = world.
note(i) = osc * env(a, 0.75 * d, t) * g <: *(1 - b), *(b)
with {
	t = (hslider("nt%i", 0, 0, 10000000, 1) : trig);
	f = hslider("nf%i", 440, 20, 8000, 0.0001);
	g = hslider("ng%i", 0, 0, 1, 0.0001);
	d = hslider("nd%i", 0.2, 0.005, 4, 0.0001);
	w = hslider("nw%i", 0, 0, 1, 0.0001);
	e = hslider("ne%i", 1, 0.1, 4, 0.0001);
	a = hslider("na%i", 0.002, 0.0002, 0.1, 0.0001);
	b = hslider("nb%i", 0, 0, 1, 0.0001);
	fr = f * (e + (1 - e) * decay(0.75 * d, t));
	osc = os.osc(fr) * (1 - w) + os.polyblep_triangle(fr) * w;
};
// Noise voice: swept bandpass / highpass / lowpass.
noise(i) = nz(16 + i) : tsvf(fr, q) : sel : *(env(a, 0.75 * d, t) * g) <: *(1 - b), *(b)
with {
	t = (hslider("zt%i", 0, 0, 10000000, 1) : trig);
	f0 = hslider("zx%i", 1000, 20, 16000, 0.0001);
	f1 = hslider("zy%i", 1000, 20, 16000, 0.0001);
	d = hslider("zd%i", 0.1, 0.005, 4, 0.0001);
	g = hslider("zg%i", 0, 0, 2, 0.0001);
	q = hslider("zq%i", 1, 0.3, 20, 0.0001);
	m = hslider("zm%i", 0, 0, 2, 0.0001);
	a = hslider("za%i", 0.002, 0.0002, 0.1, 0.0001);
	b = hslider("zb%i", 0, 0, 1, 0.0001);
	fr = sweep(f0, f1, 0.75 * d, t);
	sel(lp, bp, hp) = select3(int(m), bp, hp, lp);
};
notes = par(i, 8, note(i)) :> _, _;
noises = par(i, 4, noise(i)) :> _, _;

// ---- Master ----------------------------------------------------------------
// Glue compression, then a lookahead peak limiter (gain reaches its target
// before the delayed peak arrives; -1 dBFS ceiling with a margin for
// inter-sample peaks), then the user volume.
limiter(l, r) = l @ L * g, r @ L * g
with {
	L = 48;
	pk = max(abs(l), abs(r)) * 1.06;
	target = min(1, 0.89 / max(pk, 0.00001));
	ca = 1 - exp(-5 / L);
	cr = 1 - exp(-1 / (0.08 * SR));
	follow(prev, x) = prev + (x - prev) * select2(x < prev, cr, ca);
	g = target : ba.slidingMin(L, L) : (follow ~ _);
};
master = co.compressor_stereo(2.5, -20, 0.008, 0.22) : *(mk), *(mk) : limiter
with { mk = ba.db2linear(7.2); };

// Level trims per layer (linear), the main balance knobs.
lvTyres = 3.2;
lvBoost = 1.8;
lvHits = 2.2;
lvOut = 1.0;

process = mixL, mixR : master : *(vol), *(vol) : lim(-1, 1), lim(-1, 1)
with {
	mono = playerEngine + tyres * lvTyres + wind + air;
	botLR = bots;
	noteBus = notes;
	noiseBus = noises;
	ui = (noteBus : _, !) + (noiseBus : _, !);
	wos = (noteBus : !, _) + (noiseBus : !, _);
	shared = (bhit + rumble) * lvBoost + (impact + thunk) * lvHits + wos;
	worldL = (mono + (botLR : _, !)) * duck + roarSide(roarSrc(8), 1) * lvBoost + shared;
	worldR = (mono + (botLR : !, _)) * duck + roarSide(roarSrc(9), 1.13) * lvBoost + shared;
	mixL = (worldL * world + ui) * lvOut;
	mixR = (worldR * world + ui) * lvOut;
};
