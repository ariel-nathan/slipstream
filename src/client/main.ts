/**
 * App shell: boot, title over a live attract race, race → results loop,
 * pause and settings. Talks to the sim only through Session and Renderer.
 */
import { type Looks, looksFromCode, PAINTS, raceLooks } from "../net/looks.ts";
import type { NetSession, Session } from "../net/session.ts";
import { TIME_ATTACK_RULES } from "../net/time-attack.ts";
import {
	Button,
	botInput,
	COUNTDOWN_TICKS,
	classTuning,
	customSeed,
	decodeSpec,
	duskLevel,
	emptyKartView,
	encodeSpec,
	type Input,
	interpolateKart,
	isNight,
	type KartState,
	type KartView,
	loadTrack,
	parseCode,
	parseSeedLabel,
	rollSeed,
	START_GOOD_BOOST_TICKS,
	seedLabel,
	specFromSeed,
	TICK_RATE,
	type Track,
	type TrackSpec,
	toBase64Url,
	VMAX,
	validCode,
	type World,
} from "../sim/index.ts";
import { GameAudio, type MusicCue, type MusicState } from "./audio/index.ts";
import { CloudError, cloud } from "./cloud/api.ts";
import type { CloudUi } from "./cloud/ui.ts";
import { dailyLabel, dailySeed } from "./daily.ts";
import { SOLO } from "./edition.ts";
import type { Editor } from "./editor/index.ts";
import { GhostRacer } from "./ghost/index.ts";
import { Graphics } from "./graphics.ts";
import {
	loadKeyboardLayout,
	onGlyphsChange,
	setGlyphBindings,
	setGlyphMouse,
} from "./input/glyphs.ts";
import { Controls, type MenuAction } from "./input/index.ts";
import { Rumble } from "./input/rumble.ts";
import { ItemFx } from "./itemfx.ts";
import { loadLooks, saveLooks } from "./looks.ts";
import {
	deviceInfo,
	immersive,
	linkWebApp,
	lockGestures,
	RotateHint,
} from "./mobile.ts";
import {
	canRestart,
	createRoom,
	type Joined,
	joinRoom,
	linkedRoom,
	RoomError,
	roomErrorText,
} from "./online.ts";
import { setKartPaints } from "./render/colors.ts";
import type { ImpactKind, Renderer } from "./render/index.ts";
import { type ReplayFrame, ReplayViewer } from "./replay/index.ts";
import { showroomKart, showroomShot } from "./showroom.ts";
import { trackTitle } from "./theme.ts";
import { type GhostChoice, TimeAttack } from "./timeattack/index.ts";
import { ControlsPanel } from "./ui/controls.ts";
import { formatTime, ordinal } from "./ui/dom.ts";
import { GarageScreen } from "./ui/garage.ts";
import { Hud, type StartResult } from "./ui/hud.ts";
import { LobbyScreen } from "./ui/lobby.ts";
import { driverName, driverNames } from "./ui/names.ts";
import { FocusKeeper, navigate, primaryOf, usable } from "./ui/nav.ts";
import {
	humanNames,
	LostScreen,
	OnlineScreen,
	RoomMenus,
	RoomToasts,
} from "./ui/online.ts";
import { RaceTracker } from "./ui/race.ts";
import { ReplayScreen } from "./ui/replay.ts";
import {
	errorScreen,
	flashChip,
	PauseScreen,
	type ResultRow,
	ResultsScreen,
	type Screen,
	SettingsScreen,
	setMenuHint,
	TitleScreen,
} from "./ui/screens.ts";
import { loadSettings, type Settings, saveSettings } from "./ui/settings.ts";
import { SteerBar } from "./ui/steerbar.ts";
import { TIP_IDS, type TipId, Tips } from "./ui/tips.ts";

/** Optional renderer capability flag for the cinematic title camera. */
interface RendererExtras {
	capabilities?: { orbit?: boolean; gpu?: string };
}

const KARTS = 12;
const BOT_SKILL = 0.75;
const RESULTS_DELAY_MS = 2600;
/** Impact frames: hard bump threshold (m/s) and minimum gap between two. */
const IMPACT_BUMP = 6;
const IMPACT_GAP_MS = 600;
/** Wall-scraping beginners bump a lot: bump impacts are rarer still. */
const IMPACT_BUMP_GAP_MS = 1500;
/** First-race tips: a corner this tight (1/m) is worth a drift. */
const SHARP_CURVATURE = 1 / 40;
const ATTRACT_MAX_S = 150;
const ATTRACT_FOCUS_MS = 9000;

const root = document.documentElement;
const canvas = document.getElementById("view") as HTMLCanvasElement;
const ui = document.getElementById("ui") as HTMLDivElement;

// ---- Settings & static UI (built before the heavy modules load) ----------

const settings: Settings = loadSettings();
root.classList.toggle("calm", settings.calm);
/** The player's kart looks (edited in place by the garage). */
const playerLooks: Looks = loadLooks();
/** Bumped whenever playerLooks changes (invalidates the race looks cache). */
let looksVersion = 0;
/** A shared kart link (?k=CODE, from the garage's Copy look): wear it. */
const sharedLooks = (() => {
	const u = new URL(location.href);
	const code = u.searchParams.get("k");
	if (code === null) return null;
	u.searchParams.delete("k");
	history.replaceState(null, "", u);
	return looksFromCode(code);
})();
if (sharedLooks) {
	Object.assign(playerLooks, sharedLooks);
	saveLooks(playerLooks);
}
lockGestures();
linkWebApp();
const graphics = new Graphics(
	settings,
	deviceInfo(new URLSearchParams(location.search).has("webgl")),
);

const controls = new Controls(ui, canvas);
// Phones and tablets start with touch hints, not keyboard glyphs until the
// first tap (a key press, pad or mouse click still switches as usual).
if (matchMedia("(pointer: coarse)").matches) {
	controls.device = "touch";
	root.dataset.device = "touch";
}
controls.autoAccel = settings.autoAccel;
controls.setTouchMode(settings.touchSteer);
const touchLayout = () =>
	controls.touch.setLayout(
		settings.touchSize,
		settings.touchOpacity,
		settings.touchLeft,
	);
touchLayout();
controls.setBindings(settings.bindings);
controls.setKeyboardSteer(settings.keyboardSteer);
/** Mouse steering (and its click-to-lock prompt) sits out touch play. */
function applyMouseSteer() {
	const on = settings.mouseSteer && controls.device !== "touch";
	if (controls.mouse.enabled !== on) controls.mouse.setEnabled(on);
}
applyMouseSteer();
controls.mouse.sens = settings.mouseSens;
// Losing Pointer Lock while racing (Esc, alt-tab) pauses, like Esc.
controls.mouse.onLockLost = () => openPause();
setGlyphBindings(settings.bindings);
setGlyphMouse(settings.mouseSteer);
loadKeyboardLayout();
/** Rumble only the pad the player is actually using. */
const rumble = new Rumble(
	() => (controls.device === "gamepad" ? controls.pad() : null),
	() => controls.device === "touch",
);
rumble.enabled = settings.vibration;
const audio = new GameAudio();
audio.setVolume(settings.volume, settings.muted);
audio.setMusicVolume(settings.musicVolume);
audio.calm = settings.calm;
const hud = new Hud(ui);
hud.calm = settings.calm;
hud.rules.calm = settings.calm;
hud.rules.onSurge = (held) => controls.setSurge(held);
const tips = new Tips(settings.tips);
hud.el.append(tips.el);
const ghost = new GhostRacer();
hud.el.querySelector(".hud-tr")?.append(ghost.el);
const steerBar = new SteerBar();
hud.el.append(steerBar.el);
/** Kart grace last frame: it only rises on a respawn (mouse recentres). */
let lastGrace = 0;
tips.onLearn = (seen) => {
	settings.tips = seen;
	saveSettings(settings);
};
hud.item.onPress = () => controls.pressItem();
const itemFx = new ItemFx({
	sound: (kind, gain) => audio.item(kind, gain),
	hit: () => impact("bump"),
});
/** Impact frames and hitstop honour calm mode and the OS reduced-motion setting. */
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const juicy = () => !settings.calm && !reducedMotion.matches;
const title = new TitleScreen();
const pause = new PauseScreen();
const settingsScreen = new SettingsScreen(settings);
const results = new ResultsScreen();
const replayScreen = new ReplayScreen();
const controlsPanel = new ControlsPanel(settings, controls);
settingsScreen.controlsSlot.append(controlsPanel.el);
controlsPanel.onChange = (key) => {
	saveSettings(settings);
	switch (key) {
		case "vibration":
			rumble.enabled = settings.vibration;
			rumble.test();
			return;
		case "keyboardSteer":
			controls.setKeyboardSteer(settings.keyboardSteer);
			return;
		case "mouseSteer":
			applyMouseSteer();
			setGlyphMouse(settings.mouseSteer);
			return;
		case "mouseSens":
			controls.mouse.sens = settings.mouseSens;
			return;
	}
	controls.setBindings(settings.bindings);
	setGlyphBindings(settings.bindings);
};
const garage = new GarageScreen(playerLooks);
const onlineScreen = new OnlineScreen();
const lostScreen = new LostScreen();
const roomMenus = new RoomMenus(pause, results);
const toasts = new RoomToasts();
const rotateHint = new RotateHint();
const focusKeeper = new FocusKeeper();
const lobbyScreen = new LobbyScreen();
ui.append(
	title.el,
	results.el,
	lobbyScreen.el,
	replayScreen.el,
	pause.el,
	settingsScreen.el,
	garage.el,
	onlineScreen.el,
	lostScreen.el,
	toasts.el,
	rotateHint.el,
);
graphics.onChange = () => settingsScreen.setGraphicsNote(graphics.describe());
/** Every glyph on screen follows the device, pad family, bindings and layout. */
function refreshGlyphs() {
	const d = controls.device;
	title.setDevice(d);
	setMenuHint(pause.hint, d, "resume");
	setMenuHint(settingsScreen.hint, d, "back");
	garage.setDevice(d);
	replayScreen.setDevice(d);
	controlsPanel.refresh();
}
onGlyphsChange(refreshGlyphs);
refreshGlyphs();
title.setReady(false);
// Focus waits for Race to be enabled (when the game is up, below).
title.show(false);

function parseSeed(): number | null {
	const raw = new URLSearchParams(location.search).get("t");
	if (raw === null || raw.trim() === "") return null;
	if (raw.trim().toLowerCase() === "daily") return dailySeed();
	const label = parseSeedLabel(raw);
	if (label !== null) return label;
	const n = Number(raw);
	return Number.isFinite(n) ? Math.abs(Math.floor(n)) >>> 0 : null;
}
const randomSeed = () => rollSeed(Math.random(), Math.random());
/** ?c=CODE: a hand-made track (track code, trackcode.ts); wins over ?t=. */
function parseTrackCode(): Uint8Array | null {
	const raw = new URLSearchParams(location.search).get("c");
	if (!raw) return null;
	const bytes = parseCode(raw);
	return bytes && validCode(bytes) ? bytes : null;
}
/** The URL names the track: ?c=CODE for a hand-made one, else ?t=SEED. */
function writeSeed(seed: number) {
	const u = new URL(location.href);
	if (code) {
		u.searchParams.set("c", toBase64Url(code));
		u.searchParams.delete("t");
	} else {
		u.searchParams.set("t", seedLabel(seed));
		u.searchParams.delete("c");
	}
	u.searchParams.delete("room");
	history.replaceState(null, "", u);
}
/** In a room the URL is the invite: ?room=CODE (the room owns the track). */
function writeRoom(code: string) {
	const u = new URL(location.href);
	u.searchParams.set("room", code);
	u.searchParams.delete("t");
	u.searchParams.delete("c");
	history.replaceState(null, "", u);
}

/** The current track's code (null: the seed's generated track). */
let code = parseTrackCode();
let seed = code ? customSeed(code) : (parseSeed() ?? randomSeed());
/**
 * Invite link opened (?room=CODE): join it once the game is up. The
 * single-player site has no rooms: the link just opens the title.
 */
const inviteCode = SOLO ? null : linkedRoom();
if (!inviteCode) writeSeed(seed);

// ---- Boot the sim session and renderer ------------------------------------

let session: Session;
let renderer: Renderer;
try {
	const [{ createLocalSession }, { createRenderer }] = await Promise.all([
		import("../net/session.ts"),
		import("./render/index.ts"),
	]);
	performance.mark("slipstream:modules");
	session = await createLocalSession({
		seed,
		code,
		karts: KARTS,
		name: settings.name,
		items: settings.items,
		rules: settings.rules,
		looks: playerLooks,
	});
	performance.mark("slipstream:session");
	renderer = await createRenderer(canvas, session.track, {
		quality: graphics.tier,
		calm: settings.calm,
	});
} catch (err) {
	console.error(err);
	title.hide();
	ui.append(
		errorScreen(
			"Can't start the race",
			"slipstream needs WebGPU or WebGL 2. Try a current version of Chrome, Edge, Firefox or Safari, and make sure hardware acceleration is on.",
		),
	);
	throw err;
}

const orbit = (renderer as RendererExtras).capabilities?.orbit === true;
const gpuLabel = (renderer as RendererExtras).capabilities?.gpu ?? "";
graphics.attach(renderer, renderer.capabilities?.software === true);

// ---- App state --------------------------------------------------------------

/** "lobby": an online room's waiting room, over its bots-only preview race. */
type Mode = "title" | "race" | "results" | "replay" | "lobby";
type Overlay =
	| "pause"
	| "settings"
	| "online"
	| "lost"
	| "garage"
	| "timeattack"
	| "editor"
	| null;
let mode: Mode = "title";
let overlay: Overlay = null;
let settingsFrom: "title" | "pause" = "title";
let paused = false;
let track: Track = session.track;
let names: string[] = [];
let lastWorld: World | null = null;
let finishAt = 0;
let wrongWayTime = 0;
let attractFocus = 0;
let attractFocusAt = 0;
let resultsRefreshAt = 0;
/** After restart(), frames from the previous race may still arrive (async sessions). */
let staleUntil = 0;
let staleTick = -1;
let staleRace = -1;
/** Race the results screen describes; later races must not overwrite it. */
let resultsRace = -1;
let resultsTick = -1;
/** Who raced in the race the results describe, and where (for its replay). */
let resultsNames: string[] = [];
let resultsLocal = -1;
let resultsLooks: Looks[] = [];
let resultsTrack: Track = session.track;
/** The results above describe the race on screen (set once per race). */
let resultsKept = false;
/** The race on screen as last drawn: names, looks and track (for results). */
let raceNames: string[] = [];
let raceLooksShown: Looks[] = [];
let raceTrack: Track = session.track;
/** The last race's replay (kept in memory only while its results are up). */
let replay: ReplayViewer | null = null;
/** Race for which the attract loop already asked for a restart. */
let attractRestartRace = -1;
let attractRestartAt = 0;
/** Online: the room we are in (its code) and its session; null when solo. */
let room: string | null = null;
let net: NetSession | null = null;
/** Online: the race the shell is showing; the room moves on by itself. */
let shownRace = -1;
/** Sim tick drawn last frame (spots the lobby preview starting over). */
let lastTick = 0;
let joining = false;
/** Bumped by each join and by backing out (a late join is then dropped). */
let joinAttempt = 0;
let roomUiAt = 0;
let namesRoster: unknown = null;

/** Current race id (-1 if the session does not report one). */
const raceOf = () => session.raceId ?? -1;

function markRestart() {
	staleTick = lastWorld?.tick ?? -1;
	staleRace = raceOf();
	staleUntil = performance.now() + 2000;
}

/** Pause/resume the local view and (solo) the authoritative race clock. */
function setPaused(on: boolean) {
	if (paused === on) return;
	paused = on;
	session.setPaused?.(on);
}

const tracker = new RaceTracker({
	countdown(n) {
		hud.countdown(String(n), false);
		audio.countdownBeep();
	},
	go() {
		hud.countdown("GO", true);
		audio.goTone();
	},
	lap(current, final, lapTime, best) {
		if (final) hud.banner("Final lap", formatTime(lapTime), "final");
		else
			hud.banner(
				`Lap ${current}`,
				best ? `Best lap · ${formatTime(lapTime)}` : formatTime(lapTime),
				best ? "best" : "",
			);
		audio.lap(final);
	},
	finish(place) {
		hud.banner("Finish", `${place}${ordinal(place)} place`, "finish");
		audio.finish(place);
		rumble.finish(place);
		finishAt = performance.now();
		impact("finish");
	},
});

function refreshNames() {
	const n = lastWorld?.karts.length ?? KARTS;
	names = driverNames(seed, n, session.localKart, settings.name);
	// Humans (online) keep the name they chose; bots keep generated names.
	// In a room every name comes from the server, so all players agree.
	const roster = session.roster;
	namesRoster = roster;
	if (roster)
		for (let i = 0; i < n; i++) {
			const r = roster[i];
			if (r?.name && (room || (i !== session.localKart && !r.bot)))
				names[i] = r.name;
		}
}

function syncTrack() {
	// The editor shows its own road until it closes.
	if (overlay === "editor") return;
	// A replay keeps its own track while the room may have moved on.
	const want = mode === "replay" && replay ? replay.track : session.track;
	if (want === track) return;
	track = want;
	renderer.setTrack(track);
	hud.minimap.setTrack(track);
	if (want !== session.track) return;
	seed = track.seed; // a room may change track by itself
	code = session.code ?? null;
	showTrackName();
}

function showTrackName() {
	title.setTrack(
		trackTitle(track),
		seed,
		seed === dailySeed() && !code ? dailyLabel() : null,
		code !== null,
	);
}

function setSeed(next: number) {
	seed = next;
	code = null;
	writeSeed(seed);
	relabelRemix();
}

/** Race a hand-made track from now on. */
function setCode(next: Uint8Array) {
	code = next;
	seed = customSeed(next);
	writeSeed(seed);
}

/** The editor's track is being raced: Remix goes back to the editor. */
function relabelRemix() {
	const e = code !== null && editedCode !== null && sameBytes(code, editedCode);
	pause.remix.textContent = e ? "Back to editor" : "Remix";
	results.remix.textContent = e ? "Back to editor" : "Remix track";
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}

// ---- Screen flow ------------------------------------------------------------

function activeScreen(): Screen | null {
	if (overlay === "editor") return editor;
	if (overlay === "settings") return settingsScreen;
	if (overlay === "timeattack") return timeAttack.hub;
	if (overlay === "garage") return garage;
	if (overlay === "pause") return pause;
	if (overlay === "online") return onlineScreen;
	if (overlay === "lost") return lostScreen;
	if (mode === "lobby") return lobbyScreen;
	if (mode === "title") return title;
	if (mode === "results") return taActive ? timeAttack.results : results;
	if (mode === "replay") return replayScreen;
	return null;
}

function startRace(newSeed?: number) {
	if (room) {
		// Online the room decides; the new race (or, in a lobby room, the
		// lobby) arrives by itself (watchRoom).
		if (!net || !canRestart(net)) return;
		session.restart(newSeed ?? seed, settings.items);
		resume();
		return;
	}
	if (newSeed !== undefined) setSeed(newSeed);
	// A time attack restarts as one: same (seeded) track, no items, its
	// pinned rules.
	if (taActive) session.restart(seed, false, TIME_ATTACK_RULES.race);
	else session.restart(seed, settings.items, settings.rules, code);
	markRestart();
	enterRace();
}

/** Show a fresh race: HUD on, menus off, per-race state reset. */
function enterRace() {
	dropReplay();
	shownRace = raceOf();
	resultsKept = false;
	syncTrack();
	tracker.reset();
	tips.reset();
	ghost.reset();
	ghost.code = code;
	itemFx.reset();
	feelTick = -1;
	startJudged = false;
	controls.reset();
	hud.clearTransient();
	hud.rules.reset();
	results.resetRows();
	finishAt = 0;
	wrongWayTime = 0;
	setPaused(false);
	overlay = null;
	mode = "race";
	refreshNames();
	title.hide();
	pause.hide();
	settingsScreen.hide();
	results.hide();
	lobbyScreen.hide();
	timeAttack.hub.hide();
	timeAttack.results.hide();
	timeAttack.ghost?.reset();
	taFinished = -1;
	hud.show(true);
	root.classList.remove("paused");
	controls.setDriving(true);
	audio.setEngineMix(1);
}

function goTitle(newSeed?: number) {
	if (room) {
		void leaveRoom();
		return;
	}
	// The usual race comes back underneath the title in a moment.
	if (taActive) void exitTimeAttack();
	if (newSeed !== undefined) setSeed(newSeed);
	dropReplay();
	session.restart(seed, settings.items, settings.rules, code);
	syncTrack();
	tracker.reset();
	tips.reset();
	ghost.reset();
	itemFx.reset();
	markRestart();
	hud.clearTransient();
	hud.rules.reset();
	setPaused(false);
	overlay = null;
	mode = "title";
	attractFocusAt = 0;
	pause.hide();
	results.hide();
	settingsScreen.hide();
	lobbyScreen.hide();
	hud.show(false);
	root.classList.remove("paused");
	controls.setDriving(false);
	title.show();
	audio.setEngineMix(0.35);
}

function openPause() {
	if (mode !== "race" || overlay) return;
	overlay = "pause";
	setPaused(true);
	root.classList.add("paused");
	controls.setDriving(false);
	audio.setEngineMix(0);
	rumble.stop();
	pause.show();
	if (net) roomMenus.update(net, settings.name);
}

/** Close the pause menu (resume() drives on; results may take over instead). */
function closePause() {
	if (overlay !== "pause") return;
	overlay = null;
	setPaused(false);
	root.classList.remove("paused");
	pause.hide();
}

function resume() {
	if (overlay !== "pause") return;
	closePause();
	controls.reset();
	controls.setDriving(true);
	audio.setEngineMix(1);
}

function openSettings() {
	settingsFrom = overlay === "pause" ? "pause" : "title";
	if (settingsFrom === "pause") pause.hide();
	else title.hide();
	overlay = "settings";
	settingsScreen.show();
}

function closeSettings() {
	controlsPanel.cancel();
	settingsScreen.hide();
	if (settingsFrom === "pause") {
		overlay = "pause";
		pause.show();
		pause.settings.focus();
	} else {
		overlay = null;
		title.show(false);
		title.settings.focus();
	}
}

// ---- Garage -----------------------------------------------------------------

/** Turntable angle of the garage kart (radians) and its speed (rad/s). */
let garageSpin = 0;
let garageTurn = 0.45;
const garageKart = emptyKartView();

function openGarage() {
	if (mode !== "title" || overlay) return;
	overlay = "garage";
	garageSpin = 0;
	title.hide();
	garage.set(playerLooks);
	garage.show();
}

function closeGarage() {
	if (overlay !== "garage") return;
	saveLooks(playerLooks);
	overlay = null;
	garage.hide();
	title.show(false);
	title.garage.focus();
}

garage.onChange = () => {
	looksVersion++;
	saveLooks(playerLooks);
};
garage.onSpin = (rad) => {
	garageSpin += rad;
};
garage.done.addEventListener("click", closeGarage);
title.garage.addEventListener("click", openGarage);

/** Looks cache for the live race: every kart's looks, bots from the seed. */
let looksKey = "";
let looksRoster: unknown = null;
let liveLooks: Looks[] = [];
function currentLooks(n: number): Looks[] {
	const roster = session.roster;
	const mine = session.spectating ? -1 : session.localKart;
	const key = `${session.track.seed}|${n}|${mine}|${looksVersion}`;
	if (key === looksKey && roster === looksRoster) return liveLooks;
	looksKey = key;
	looksRoster = roster;
	const given = Array.from({ length: n }, (_, i) => roster?.[i]?.looks ?? null);
	// Our own kart always shows the garage's current looks.
	if (mine >= 0 && mine < n) given[mine] = playerLooks;
	liveLooks = raceLooks(session.track.seed, n, given);
	return liveLooks;
}
/** Looks whose colours the UI (minimap, results, replay) currently shows. */
let paintedLooks: Looks[] | null = null;

// ---- Online rooms ---------------------------------------------------------

function openOnline() {
	if (SOLO || mode !== "title" || overlay) return;
	overlay = "online";
	cloudUi?.reset();
	title.hide();
	onlineScreen.setName(settings.name);
	onlineScreen.show();
}

function closeOnline() {
	if (overlay !== "online") return;
	// Backing out of a join in progress: it is dropped when it lands.
	joinAttempt++;
	joining = false;
	cloudUi?.reset();
	overlay = null;
	onlineScreen.hide();
	onlineScreen.clear();
	title.show(false);
	title.online.focus();
}

/**
 * The name to race under online; a blank or default name gets the account's
 * (cloud mode), else a generated one.
 */
function onlineName(): string {
	let name = onlineScreen.driverName;
	if (!name || name === "You")
		name = cloudApi?.profile?.name || driverName(randomSeed(), 0).slice(0, 16);
	if (name !== settings.name) {
		settings.name = name;
		saveSettings(settings);
	}
	onlineScreen.setName(name);
	return name;
}

async function goOnline(
	busy: string,
	join: (name: string) => Promise<Joined>,
): Promise<void> {
	if (joining) return;
	joining = true;
	const attempt = ++joinAttempt;
	onlineScreen.setBusy(busy);
	try {
		const joined = await join(onlineName());
		if (attempt !== joinAttempt || overlay !== "online") {
			joined.session.close(); // backed out meanwhile
			return;
		}
		enterRoom(joined);
	} catch (e) {
		console.warn(`slipstream: ${roomErrorText(e)}`);
		if (attempt !== joinAttempt) return; // backed out meanwhile
		// A wrong code needs editing, not retrying; a closed ranked race is
		// gone for good (and its link with it); a rate limit needs a pause.
		const typo = e instanceof RoomError && e.kind === "missing";
		const ended = e instanceof RoomError && e.kind === "ended";
		const limited = e instanceof CloudError && e.status === 429;
		if (ended) {
			onlineScreen.setCode("");
			writeSeed(seed);
		}
		onlineScreen.setError(
			roomErrorText(e),
			typo || ended || limited ? null : () => void goOnline(busy, join),
		);
		if (typo) onlineScreen.code.select();
	} finally {
		if (attempt === joinAttempt) joining = false;
	}
}

const opts = (name: string) => ({
	seed,
	code,
	karts: KARTS,
	name,
	items: settings.items,
	looks: playerLooks,
});
onlineScreen.onCreate = () =>
	void goOnline("Creating a room…", (name) => createRoom(opts(name)));
onlineScreen.onJoin = (code) =>
	void goOnline(`Joining ${code}…`, (name) => joinRoom(code, opts(name), true));
/** Cloud mode (accounts, quick play, ranked): see cloud/api.ts. */
let cloudUi: CloudUi | null = null;
const cloudApi = SOLO ? null : cloud();
if (!SOLO && cloudApi) {
	const { CloudUi } = await import("./cloud/ui.ts");
	cloudUi = new CloudUi(cloudApi, onlineScreen, title, {
		join: goOnline,
		opts,
		openOnline,
		// The saved name (the panel's field is still empty at this point).
		driverName() {
			onlineScreen.setName(settings.name);
			return onlineName();
		},
		adoptName(name) {
			if (name === settings.name) return;
			settings.name = name;
			saveSettings(settings);
		},
	});
}

// ---- Daily Time Attack ------------------------------------------------------
// The day's track alone: a one-kart, no-items solo session replaces the
// usual one for the run and its results (src/client/timeattack/).

const timeAttack = new TimeAttack(cloudApi, () => settings.name || "You");
ui.append(timeAttack.hub.el, timeAttack.results.el, timeAttack.toasts.el);
/** The running session is the time attack one (one kart, no items). */
let taActive = false;
/** Bumped on entering and leaving: a session that lands late is dropped. */
let taSwap = 0;
let taStarting = false;
/** Race whose finish was already handed to timeAttack.finish. */
let taFinished = -1;
let taChoice: GhostChoice = "best";

/** Title chip: the hub over the title (medals, your best, the board). */
function openTimeAttack() {
	if (mode !== "title" || overlay || room) return;
	overlay = "timeattack";
	timeAttack.fromResults = false;
	title.hide();
	const daily = dailySeed();
	const t = track.seed === daily && !code ? track : loadTrack(daily);
	void timeAttack.open(daily, t, trackTitle(t), dailyLabel());
	timeAttack.hub.show();
}

/** Results → the hub (Back comes back to the results). */
function openTimeAttackBoard() {
	if (mode !== "results" || !taActive || overlay) return;
	overlay = "timeattack";
	timeAttack.fromResults = true;
	timeAttack.results.hide();
	timeAttack.hub.show();
	void timeAttack.refreshBoard();
}

function closeTimeAttackHub() {
	if (overlay !== "timeattack") return;
	overlay = null;
	timeAttack.hub.hide();
	if (timeAttack.fromResults && mode === "results") {
		timeAttack.results.show(false);
		timeAttack.results.focusOn(timeAttack.results.leaderboard);
	} else {
		title.show(false);
		title.focusOn(title.timeAttack);
	}
}

/** Start a run, racing your best ghost or the ladder's (the next time up). */
async function startTimeAttack(choice: GhostChoice = taChoice) {
	if (room || taStarting || !timeAttack.track) return;
	taStarting = true;
	taChoice = choice;
	timeAttack.hub.setBusy(true);
	const swap = ++taSwap;
	try {
		const g =
			choice === "ladder" || settings.ghost
				? timeAttack.makeGhost(choice)
				: Promise.resolve(null);
		if (!taActive) {
			const { createLocalSession } = await import("../net/session.ts");
			const s = await createLocalSession({
				seed: timeAttack.seed,
				karts: 1,
				items: false,
				rules: TIME_ATTACK_RULES.race,
				name: settings.name,
				looks: playerLooks,
			});
			if (swap !== taSwap) {
				s.close();
				return;
			}
			swapSession(s);
			taActive = true;
		}
		const ghostRun = await g;
		if (!ghostRun) {
			timeAttack.ghost?.dispose();
			timeAttack.ghost = null;
		} else hud.el.querySelector(".hud-tr")?.append(ghostRun.el);
	} catch (e) {
		console.warn("slipstream: couldn't start the time attack", e);
		return;
	} finally {
		taStarting = false;
		timeAttack.hub.setBusy(false);
	}
	if (!taActive) return;
	timeAttack.hub.hide();
	timeAttack.results.hide();
	overlay = null;
	setSeed(timeAttack.seed);
	session.restart(seed, false, TIME_ATTACK_RULES.race);
	markRestart();
	enterRace();
}

/** Back to the usual race (bots, items) after a time attack. */
async function exitTimeAttack() {
	if (!taActive) return;
	taActive = false;
	const swap = ++taSwap;
	timeAttack.ghost?.dispose();
	timeAttack.ghost = null;
	timeAttack.hub.hide();
	timeAttack.results.hide();
	try {
		const { createLocalSession } = await import("../net/session.ts");
		const s = await createLocalSession({
			seed,
			karts: KARTS,
			name: settings.name,
			items: settings.items,
			rules: settings.rules,
			looks: playerLooks,
		});
		if (swap !== taSwap || taActive || room) s.close();
		else swapSession(s);
	} catch (e) {
		console.warn("slipstream: couldn't start the solo race", e);
	}
}

title.timeAttack.addEventListener("click", openTimeAttack);
timeAttack.hub.start.addEventListener(
	"click",
	() => void startTimeAttack("best"),
);
timeAttack.hub.ladder.addEventListener(
	"click",
	() => void startTimeAttack("ladder"),
);
timeAttack.hub.back.addEventListener("click", closeTimeAttackHub);
timeAttack.results.again.addEventListener(
	"click",
	() => void startTimeAttack(),
);
timeAttack.results.ladder.addEventListener(
	"click",
	() => void startTimeAttack("ladder"),
);
timeAttack.results.leaderboard.addEventListener("click", openTimeAttackBoard);
timeAttack.results.title.addEventListener("click", () => goTitle());

/** Invite links re-open a room that has emptied out, so they always work. */
function joinLink(code: string) {
	openOnline();
	onlineScreen.setCode(code);
	void goOnline(`Joining ${code}…`, (name) =>
		joinRoom(code, opts(name), false),
	);
}

/** Replace the running session (solo ↔ online); the old one is closed. */
function swapSession(next: Session) {
	const old = session;
	session = next;
	old.close();
	dropReplay();
	lastWorld = null;
	names = [];
	staleUntil = 0;
	attractRestartRace = -1;
	tracker.reset();
	syncTrack();
}

function enterRoom({ code, session: s }: Joined) {
	// A ranked search still running would find a match nobody takes.
	cloudUi?.reset();
	swapSession(s);
	room = code;
	net = s;
	writeRoom(code);
	roomMenus.set(code);
	toasts.reset();
	onlineScreen.hide();
	onlineScreen.clear();
	// The room says Lobby before Welcome, so this is known by now. Mid-race
	// joiners watch the race first.
	if (s.lobby?.phase === "lobby") enterLobby();
	else enterRace();
}

/** Online: the room's lobby, over its bots-only preview of the next track. */
function enterLobby() {
	shownRace = raceOf();
	syncTrack();
	tracker.reset();
	itemFx.reset();
	hud.clearTransient();
	hud.rules.reset();
	setPaused(false);
	overlay = null;
	mode = "lobby";
	attractFocusAt = 0;
	title.hide();
	pause.hide();
	settingsScreen.hide();
	results.hide();
	replayScreen.hide();
	hud.show(false);
	root.classList.remove("paused");
	controls.setDriving(false);
	audio.setEngineMix(0.35);
	updateLobby();
	lobbyScreen.show();
}

let lobbyTrack: Track | null = null;
/** Name of the lobby's track (the preview usually already runs on it). */
function lobbyTrackName(seed: number, code?: Uint8Array | null): string {
	if (session.track.seed === seed) return trackTitle(session.track);
	if (lobbyTrack?.seed !== seed) lobbyTrack = loadTrack(seed, code);
	return trackTitle(lobbyTrack);
}

function updateLobby() {
	const l = net?.lobby;
	if (!room || !net || !l) return;
	lobbyScreen.update({
		code: room,
		lobby: l,
		me: net.playerId,
		countdown: net.lobbyCountdown,
		trackName: lobbyTrackName(l.settings.seed, l.settings.code),
		// The race the results showed, if the room still keeps its replay.
		canReplay: l.lastRace >= 0 && l.lastRace === resultsRace,
	});
}

lobbyScreen.onReady = (ready, watch) => net?.setReady(ready, watch);
lobbyScreen.onSettings = (s) => net?.setRoomSettings(s);
lobbyScreen.onStart = () => net?.startNow();
lobbyScreen.leave.addEventListener("click", () => void leaveRoom());
lobbyScreen.replay.addEventListener("click", () => enterReplay());

/** A leaveRoom() in progress (callers share it). */
let leaving: Promise<void> | null = null;

/** Back to solo: a fresh local session, then the title's attract race. */
function leaveRoom(): Promise<void> {
	if (!room) return Promise.resolve();
	leaving ??= swapToSolo().finally(() => {
		leaving = null;
	});
	return leaving;
}

async function swapToSolo() {
	let solo: Session | null = null;
	try {
		const { createLocalSession } = await import("../net/session.ts");
		solo = await createLocalSession({
			seed,
			code,
			karts: KARTS,
			name: settings.name,
			looks: playerLooks,
		});
	} catch (e) {
		console.warn("slipstream: couldn't start the solo race", e);
	}
	// Out of the room either way: without a solo race the title shows over
	// the (closed) room session until the next one replaces it.
	const old = net;
	room = null;
	net = null;
	roomMenus.set(null);
	toasts.reset();
	if (solo) swapSession(solo);
	else old?.close();
	writeSeed(seed);
	lostScreen.hide();
	goTitle();
}

// ---- Track editor (its own chunk, loaded on first use) ----------------------

let editor: Editor | null = null;
let editorLoading = false;
/** The editor's road the renderer was last given (null: the race's own). */
let editorShown: Track | null = null;
/** A parked kart on the editor's road, for scale. */
const editorKart = emptyKartView();
/** The code last test-driven from the editor. */
let editedCode: Uint8Array | null = null;

/** The current track as an editable spec (a seed's track is remixed). */
function currentSpec(): TrackSpec {
	return (code && decodeSpec(code)) || specFromSeed(seed);
}

async function openEditor(spec: TrackSpec) {
	if (room || editorLoading) return;
	if (!editor) {
		editorLoading = true;
		try {
			const m = await import("./editor/index.ts");
			editor = new m.Editor({ test: testDrive, close: closeEditor });
			ui.append(editor.el);
		} catch (e) {
			console.warn("slipstream: couldn't load the track editor", e);
			return;
		} finally {
			editorLoading = false;
		}
	}
	if (room) return;
	// The editor draws the 3D world itself: the attract race waits, paused.
	if (mode !== "title" || overlay) goTitle();
	title.hide();
	overlay = "editor";
	editorShown = null;
	setPaused(true);
	renderer.setOverlay?.(editor.scene.group);
	editor.open(spec);
	if (location.search.includes("debug"))
		(globalThis as Record<string, unknown>).__slipstreamEditor = editor;
}

/** Out of the editor; `restore`: back to the race's own road. */
function leaveEditor(restore: boolean) {
	editor?.hide();
	renderer.setOverlay?.(null);
	overlay = null;
	if (restore && editorShown && editorShown !== track) renderer.setTrack(track);
	editorShown = null;
}

function closeEditor() {
	leaveEditor(true);
	setPaused(false);
	title.show();
}

/** Editor -> race: a solo race on the hand-made track, right now. */
function testDrive(next: Uint8Array) {
	// The renderer keeps the editor's road until the race's own copy of it
	// replaces it (syncTrack), so the view doesn't flash back to the title's.
	leaveEditor(false);
	if (controls.device === "touch") immersive();
	setCode(next);
	editedCode = next;
	relabelRemix();
	session.restart(seed, settings.items, settings.rules, code);
	markRestart();
	enterRace();
}

function showLost() {
	if (!room || overlay === "lost") return;
	if (mode === "replay") {
		mode = "results";
		replayScreen.hide();
	}
	overlay = "lost";
	pause.hide();
	settingsScreen.hide();
	results.hide();
	lobbyScreen.hide();
	root.classList.add("paused");
	controls.setDriving(false);
	audio.setEngineMix(0);
	lostScreen.setRoom(room);
	lostScreen.show();
}

/** Per frame while in a room: dropped connection, the room's next race, UI. */
function watchRoom(now: number) {
	if (!room || !net || leaving) return;
	if (!net.connected) {
		// A ranked room closes itself after its race: show the new rating.
		if (cloudUi?.rankedOver(net)) {
			void leaveRoom().then(() => cloudUi?.afterRanked());
			return;
		}
		return showLost();
	}
	// The room moves on by itself; a replay being watched holds the view.
	const lobby = net.lobby;
	if (lobby?.phase === "lobby") {
		// Back from the race (results shown): the lobby. Its preview races
		// come and go underneath without leaving it.
		if (
			(mode === "race" || mode === "results") &&
			(overlay === null || overlay === "pause")
		) {
			// Results skipped (the page was hidden, or a menu was open):
			// still keep the race for the lobby's Watch replay.
			if (mode === "race") recordResults();
			enterLobby();
		}
		if (mode === "lobby") updateLobby();
	} else if (
		mode !== "title" &&
		mode !== "replay" &&
		!overlay &&
		raceOf() !== shownRace
	)
		enterRace();
	if (net.roster !== namesRoster) refreshNames();
	if (now < roomUiAt) return;
	roomUiAt = now + 250;
	roomMenus.update(net, settings.name);
	toasts.observe(humanNames(net));
}

title.online.addEventListener("click", () => {
	if (SOLO)
		title.showNotice(
			"Online racing is coming soon. For now, race the bots or set a time on the daily track.",
		);
	else openOnline();
});
onlineScreen.back.addEventListener("click", closeOnline);
lostScreen.leave.addEventListener("click", () => void leaveRoom());
lostScreen.reconnect.addEventListener("click", () => {
	const code = room;
	if (!code) return;
	void leaveRoom().then(() => joinLink(code));
});

/**
 * Keep who raced the race on screen, and where, for its results and replay
 * (once per race, even if the results never get shown).
 */
function recordResults() {
	if (resultsKept) return;
	resultsKept = true;
	resultsRace = shownRace;
	resultsTick = -1;
	resultsNames = raceNames.slice();
	resultsLocal = session.spectating ? -1 : session.localKart;
	resultsLooks = raceLooksShown;
	resultsTrack = raceTrack;
}

function showResults() {
	recordResults();
	if (taActive) {
		// Time attack: its own results (the run is checked and sent meanwhile).
		mode = "results";
		hud.show(false);
		controls.setDriving(false);
		audio.setEngineMix(0.5);
		timeAttack.results.show();
		return;
	}
	mode = "results";
	results.replay.hidden = !session.fetchReplay;
	hud.show(false);
	controls.setDriving(false);
	audio.setEngineMix(0.5);
	updateResults();
	const g = settings.ghost ? ghost.summary() : null;
	results.setNote(
		g
			? `${g.improved ? "New ghost lap" : "Ghost lap"} · ${formatTime(g.best)}`
			: "",
		g?.improved,
	);
	results.show();
}

function updateResults() {
	const w = lastWorld;
	if (!w) return;
	// Once the room moves on to its next race (intermission over), keep the
	// finished race's table instead of showing the new grid.
	if (raceOf() !== resultsRace || w.tick < resultsTick) return;
	resultsTick = w.tick;
	const rows: ResultRow[] = w.karts.map((k, i) => {
		const r = tracker.records[i];
		return {
			id: k.id,
			place: k.place,
			name: names[i] ?? `Driver ${i + 1}`,
			time: r?.finish ?? -1,
			best: r?.best ?? 0,
			player: i === session.localKart,
		};
	});
	rows.sort((a, b) => a.place - b.place);
	results.setRows(rows, track.theme.name, w.phase === "finished");
}

// ---- Replays -----------------------------------------------------------------

/** Results → the broadcast replay of the race they describe. */
function enterReplay() {
	if ((mode !== "results" && mode !== "lobby") || overlay) return;
	if (replay?.raceId !== resultsRace) {
		replay?.close();
		replay = new ReplayViewer(
			{
				fetchReplay: (raceId, from) =>
					session.fetchReplay?.(raceId, from) ?? Promise.resolve(null),
			},
			resultsRace,
			resultsTrack,
			resultsLocal,
			(t, x, z) => renderer.clearance?.(t, x, z) ?? null,
		);
	} else {
		replay.seek(0);
		replay.playing = true;
	}
	mode = "replay";
	results.hide();
	lobbyScreen.hide();
	hud.show(false);
	controls.setDriving(false);
	audio.setEngineMix(0.8);
	replayScreen.setPlaying(replay.playing);
	replayScreen.show();
}

/** Esc / B / the close button: back to the results. */
function exitReplay() {
	if (mode !== "replay") return;
	if (replay) replay.playing = false;
	replayScreen.hide();
	// A lobby room that went back to its lobby meanwhile: go there.
	if (room && net?.lobby?.phase === "lobby") {
		enterLobby();
		lobbyScreen.focusOn(lobbyScreen.replay);
		return;
	}
	mode = "results";
	audio.setEngineMix(0.5);
	updateResults();
	results.show(false);
	results.focusOn(results.replay);
}

function dropReplay() {
	replay?.close();
	replay = null;
	replayScreen.hide();
}

replayScreen.onPlay = () => {
	replay?.togglePlay();
	if (replay) replayScreen.setPlaying(replay.playing);
};
replayScreen.onSkip = (s) => replay?.skip(s);
replayScreen.onSeek = (s) => replay?.seek(s);
replayScreen.onSpeed = (s) => replay?.setSpeed(s);
replayScreen.onFollow = (on) => replay?.setFollow(on);
replayScreen.onExit = exitReplay;
results.replay.addEventListener("click", enterReplay);

/** Menu actions while watching (keyboard shortcuts live in ReplayScreen). */
function replayAction(a: MenuAction, device: string) {
	const v = replay;
	switch (a) {
		case "pause":
		case "back":
			exitReplay();
			audio.back();
			return;
		case "confirm": {
			const f = document.activeElement as HTMLElement | null;
			const inside = !!f && f !== document.body && replayScreen.el.contains(f);
			// Keyboard Enter on a focused control is handled natively.
			if (device === "keyboard" && inside) return;
			if (inside && f) f.click();
			else v?.togglePlay();
			return;
		}
		case "left":
		case "shoulderL":
			v?.skip(-10);
			return;
		case "right":
		case "shoulderR":
			v?.skip(10);
			return;
		case "faceX":
			v?.cycleSpeed();
			return;
		case "faceY":
			if (v) v.setFollow(!v.followMe);
			return;
		default:
			if (navigate(replayScreen.el, a)) audio.click();
	}
}

/** Touch: going racing asks for fullscreen + landscape (needs the tap). */
const goImmersive = () => {
	if (controls.device === "touch") immersive();
};
for (const b of [
	title.race,
	results.again,
	results.newTrack,
	pause.restart,
	onlineScreen.create,
	onlineScreen.join,
	lobbyScreen.ready,
	lobbyScreen.start,
])
	b.addEventListener("click", goImmersive);
title.race.addEventListener("click", () => startRace());
title.newTrack.addEventListener("click", () => goTitle(randomSeed()));
title.daily.addEventListener("click", () => goTitle(dailySeed()));
title.settings.addEventListener("click", openSettings);
pause.resume.addEventListener("click", resume);
pause.restart.addEventListener("click", () => startRace());
pause.settings.addEventListener("click", openSettings);
pause.quit.addEventListener("click", () => goTitle());
title.create.addEventListener(
	"click",
	() => void openEditor({ ...currentSpec(), points: [], start: null }),
);
for (const b of [title.remix, pause.remix, results.remix])
	b.addEventListener("click", () => void openEditor(currentSpec()));
for (const b of [pause.copyCode, results.copyCode])
	b.addEventListener("click", () => {
		// A generated track copies as its remix code (the same road).
		const bytes = code ?? encodeSpec(specFromSeed(seed));
		void navigator.clipboard?.writeText(toBase64Url(bytes)).then(
			() => flashChip(b, "Copied"),
			() => flashChip(b, "Copy failed"),
		);
	});
settingsScreen.done.addEventListener("click", closeSettings);
results.again.addEventListener("click", () => startRace());
results.newTrack.addEventListener("click", () => startRace(randomSeed()));
results.title.addEventListener("click", () => goTitle());

settingsScreen.onChange = (s, key) => {
	saveSettings(s);
	switch (key) {
		case "graphics":
			graphics.changed();
			break;
		case "touchSize":
		case "touchOpacity":
		case "touchLeft":
			touchLayout();
			break;
		case "calm":
			renderer.setOptions({ calm: s.calm });
			hud.calm = s.calm;
			hud.rules.calm = s.calm;
			audio.calm = s.calm;
			root.classList.toggle("calm", s.calm);
			break;
		case "autoAccel":
			controls.autoAccel = s.autoAccel;
			break;
		case "volume":
		case "muted":
			audio.setVolume(s.volume, s.muted);
			break;
		case "musicVolume":
			audio.setMusicVolume(s.musicVolume);
			break;
		case "name":
			refreshNames();
			break;
		case "touchSteer":
			controls.setTouchMode(s.touchSteer);
			break;
		case "tips":
			tips.resetSeen(s.tips);
			break;
	}
};

// UI sounds for any button press in menus.
ui.addEventListener("click", (e) => {
	const b = (e.target as HTMLElement).closest("button");
	if (!b || b.closest(".touch")) return;
	if (b.hasAttribute("data-primary")) audio.confirm();
	else audio.click();
});

// Audio needs a real user gesture to start. A touch only counts as one when
// it ends (pointerup / touchend: iOS and Android ignore pointerdown).
const unlock = () => audio.unlock();
for (const type of ["pointerdown", "pointerup", "touchend", "keydown"])
	window.addEventListener(type, unlock, { capture: true });

controls.onDeviceChange = () => {
	applyMouseSteer();
	refreshGlyphs();
};

/**
 * Esc / B / Start outside a race: close the open menu, take back a Ready in
 * the lobby, or leave the results (not on Start) / a lost room for the title
 * (in a room that means leaving it, like the "Leave room" button). False:
 * nothing to do.
 */
function menuBack(): boolean {
	if (overlay === "settings") closeSettings();
	else if (overlay === "timeattack") closeTimeAttackHub();
	else if (overlay === "garage") closeGarage();
	else if (overlay === "pause") resume();
	else if (overlay === "online") {
		if (!cloudUi?.back()) closeOnline();
	} else if (overlay === "lost") void leaveRoom();
	else if (overlay === "editor") {
		if (!editor?.back()) closeEditor();
	} else if (overlay) return false;
	else if (mode === "lobby") return lobbyScreen.unready();
	else if (mode === "results") goTitle();
	else return false;
	return true;
}

controls.onAction = (a: MenuAction, device, key) => {
	if (device !== "keyboard") audio.unlock();
	if (mode === "replay" && !overlay) {
		replayAction(a, device);
		return;
	}
	// The editor's own keys: shoulders pick a corner, arrows move it.
	if (
		overlay === "editor" &&
		a !== "back" &&
		a !== "pause" &&
		editor?.action(a)
	)
		return;
	// Screen-specific gamepad shortcuts: only the replay has any.
	if (overlay === "garage") {
		if (a === "faceX") garage.random.click();
		if (a === "shoulderL" || a === "shoulderR")
			garageSpin += a === "shoulderL" ? -0.6 : 0.6;
	}
	if (a === "faceX" || a === "faceY" || a === "shoulderL" || a === "shoulderR")
		return;
	if (a === "pause") {
		if (mode === "race" && !overlay) openPause();
		// Start / P mashed at the finish (the results replace the pause menu)
		// must not leave the results: only Esc / B / Backspace do.
		else if (mode !== "results" || overlay || key === "Escape") menuBack();
		return;
	}
	const screen = activeScreen();
	if (!screen) return;
	if (a === "back") {
		if (menuBack()) audio.back();
		return;
	}
	const focused = document.activeElement as HTMLElement | null;
	const onScreen =
		focused !== null &&
		focused !== document.body &&
		screen.el.contains(focused);
	const inside = onScreen && focused !== null && usable(focused);
	if (a === "confirm") {
		// Keyboard Enter/Space on a focused control is handled natively.
		if (device === "keyboard" && inside) return;
		if (inside) {
			focused?.click();
			return;
		}
		// Nothing focused: press the primary control if it is showing;
		// otherwise just bring focus back (never press a hidden button).
		const p = onScreen ? null : primaryOf(screen.el);
		if (p) p.click();
		else navigate(screen.el, "down");
		return;
	}
	if (navigate(screen.el, a)) audio.click();
};

document.addEventListener("visibilitychange", () => {
	if (!document.hidden) {
		audio.resume();
		return;
	}
	openPause();
	rumble.stop();
	audio.suspend();
	if (mode === "replay" && replay) replay.playing = false;
});

/** A race turned to portrait on a phone: pause behind the hint, resume after. */
let rotatePaused = false;
rotateHint.onChange = (shown) => {
	if (shown && mode === "race" && !overlay) {
		openPause();
		rotatePaused = overlay === "pause";
	} else if (!shown && rotatePaused) {
		rotatePaused = false;
		if (overlay === "pause") resume();
	}
};

// ---- Rendering --------------------------------------------------------------

const resize = () => graphics.resize();
window.addEventListener("resize", resize);
resize();
graphics.onChange();
hud.minimap.setTrack(track);
showTrackName();
title.setReady(true);
performance.mark("slipstream:title");
const readyAt = performance.now();
if (document.activeElement === document.body || !document.activeElement)
	title.focusPrimary();
root.classList.add("ready");
if (inviteCode) joinLink(inviteCode);
else if (sharedLooks) openGarage();

function wrongWayScore(k: KartState, t: Track): number {
	const L = t.length;
	const s = ((k.s % L) + L) % L;
	const i = Math.min(t.count - 1, Math.floor(s / t.spacing));
	const tx = t.tangent[i * 3] as number;
	const tz = t.tangent[i * 3 + 2] as number;
	const sp = Math.hypot(k.vx, k.vz);
	if (sp > 2) return (k.vx * tx + k.vz * tz) / sp;
	return Math.sin(k.yaw) * tx + Math.cos(k.yaw) * tz;
}

/** A drift-worthy corner starts 8-40 m ahead of arc length `s`. */
function sharpAhead(t: Track, s: number): boolean {
	const n = t.count;
	const i0 = Math.floor(s / t.spacing);
	const from = Math.round(8 / t.spacing);
	const to = Math.round(40 / t.spacing);
	for (let o = from; o <= to; o++) {
		const c = t.curvature[(((i0 + o) % n) + n) % n] as number;
		if (Math.abs(c) > SHARP_CURVATURE) return true;
	}
	return false;
}

// ---- Music: what the soundtrack should play for the screen and race state --

function musicFor(
	w: World,
	local: number,
	view: KartView | undefined,
): MusicState {
	const me = w.karts[local];
	const racing = mode === "race" && w.phase === "racing";
	// Finished: the finish sting (audio.finish) hands over to the results loop.
	const done = (me?.finishTick ?? -1) >= 0;
	let cue: MusicCue = "none";
	if (mode === "title") cue = "title";
	else if (mode === "lobby") cue = "lobby";
	else if (mode === "results") cue = "results";
	else if (mode === "replay") cue = "race";
	else if (mode === "race")
		cue = done || w.phase === "finished" ? "results" : racing ? "race" : "none";
	const inRace = racing && !done && !!me;
	const env = (mode === "replay" && replay ? replay.track : track).theme.env;
	const menu = overlay === "pause" || overlay === "lost";
	return {
		cue,
		env,
		final: inRace && (me?.lap ?? 0) >= w.laps - 1,
		boost: inRace && view?.boosting === true,
		front: inRace && me?.place === 1 && w.karts.length > 1,
		level: menu ? 0.6 : mode === "replay" ? 0.75 : 1,
		muffle: menu || (overlay === "settings" && mode === "race"),
	};
}

// ---- Impact frames + hitstop (render/audio only; the sim never pauses) -----

let lastImpactAt = -Infinity;
let lastBumpImpactAt = -Infinity;
function impact(kind: ImpactKind, force = false) {
	if (!force && !juicy()) return;
	const now = performance.now();
	if (!force && kind !== "finish") {
		if (now - lastImpactAt < IMPACT_GAP_MS) return;
		if (kind === "bump" && now - lastBumpImpactAt < IMPACT_BUMP_GAP_MS) return;
	}
	lastImpactAt = now;
	if (kind === "bump") lastBumpImpactAt = now;
	renderer.impact?.(kind);
	audio.impact(kind);
}

/** The launch at GO was judged for this race. */
let startJudged = false;
/** How the local kart left the grid, judged once on the first racing ticks. */
function judgeStart(curr: World, local: number): StartResult | null {
	if (startJudged || curr.phase !== "racing") return null;
	startJudged = true;
	const k = curr.karts[local];
	// Joined late / missed the start: nothing to say.
	if (!k || curr.tick - curr.phaseTick > 12) return null;
	if (k.stall > 0) return "stall";
	if (k.boost > START_GOOD_BOOST_TICKS) return "perfect";
	if (k.boost > 0) return "good";
	return null;
}

function launch(result: StartResult, local: number) {
	hud.start(result);
	audio.start(result);
	if (result === "stall") {
		renderer.effect?.("stall", local);
		rumble.stall();
	} else if (result === "perfect") {
		renderer.effect?.("perfectStart", local);
		impact("start");
		rumble.perfectStart();
	}
}

/** Local kart sim state at the last observed tick (edge detection). */
let feelTick = -1;
let feelDrift = 0;
let feelLevel = 0;
function detectImpacts(prev: World, curr: World, local: number) {
	const k = curr.karts[local];
	if (!k || curr.tick === feelTick) return;
	const gap = curr.tick - feelTick;
	if (feelTick >= 0 && gap > 0 && gap < 30 && curr.phase === "racing") {
		// Drift released into a boost (a cancel sets driftLock instead).
		const released =
			feelDrift !== 0 && k.drift === 0 && k.driftLock === 0 && k.boost > 0;
		const pb = prev.tick > feelTick ? (prev.karts[local]?.bump ?? 0) : 0;
		const bump = Math.max(k.bump, pb);
		// Rumble ignores calm mode (it has its own setting) and the impact gaps.
		if (released && feelLevel >= 1) rumble.boost(feelLevel);
		else if (k.drift !== 0 && k.driftLevel > feelLevel)
			rumble.tier(k.driftLevel);
		if (bump >= IMPACT_BUMP) rumble.bump(bump, IMPACT_BUMP);
		if (released && feelLevel >= 2)
			impact(feelLevel >= 3 ? "drift3" : "drift2");
		else if (bump >= IMPACT_BUMP) impact("bump");
	}
	feelTick = curr.tick;
	feelDrift = k.drift;
	feelLevel = k.driftLevel;
}

function leaderIndex(w: World): number {
	for (let i = 0; i < w.karts.length; i++)
		if (w.karts[i]?.place === 1) return i;
	return 0;
}

const views: KartView[] = [];
/** Karts that crossed the line (their drivers celebrate). */
const cheers: boolean[] = [];
let lastNow = performance.now();
let simClock = lastNow;
let fpsFrames = 0;
let fpsAt = lastNow;
let fps = 0;

/** Debug: ?autopilot lets the bot brain drive the player's kart (testing). */
const AUTOPILOT = new URLSearchParams(location.search).has("autopilot");
/** Debug: ?perf shows frame time, draw calls and triangles (render/stats.ts). */
let perf: import("./render/stats.ts").PerfStats | null = null;
if (new URLSearchParams(location.search).has("perf"))
	void import("./render/stats.ts").then((m) => {
		perf = new m.PerfStats(true);
	});

if (new URLSearchParams(location.search).has("debug"))
	Object.assign(window, {
		slipstream: {
			/** The live session (solo, or the online room's). */
			get session() {
				return session;
			},
			audio,
			world: () => lastWorld,
			tracker,
			startRace,
			goTitle,
			garage,
			openGarage,
			closeGarage,
			/** Garage turntable: set the angle and speed (screenshots). */
			spin(angle: number, speed = 0) {
				garageSpin = angle;
				garageTurn = speed;
			},
			/** The player's looks (edit via the garage to persist). */
			looks: playerLooks,
			/** Every kart's looks in the live race. */
			raceLooks: () => currentLooks(lastWorld?.karts.length ?? KARTS),
			/** The replay being watched (or last watched), if any. */
			replay: () => replay,
			/** Daily Time Attack: its state, and the hub / run entry points. */
			timeAttack,
			openTimeAttack,
			startTimeAttack,
			taActive: () => taActive,
			enterReplay,
			exitReplay,
			renderer,
			/** Play an impact frame + hitstop now (ignores calm / rate limit). */
			impact: (kind: ImpactKind = "drift3") => impact(kind, true),
			/** Show a first-race tip now (does not mark it seen). */
			tip: (id: TipId = "drift") => tips.force(id, controls.device),
			tipIds: TIP_IDS,
			hud,
			results,
			/** Online lobby screen and the app mode (title, race, lobby...). */
			lobby: lobbyScreen,
			mode: () => mode,
			tips,
			controls,
			rumble,
			/** Graphics tier / Auto's adaptive resolution. */
			graphics,
		},
	});

function frame(now: number) {
	requestAnimationFrame(frame);
	perf?.begin(now);
	const frameMs = now - lastNow;
	const dt = Math.min(0.25, Math.max(0, frameMs / 1000));
	lastNow = now;
	rotateHint.setRacing(mode === "race");
	focusKeeper.check(activeScreen()?.el ?? null);
	// Auto graphics: measure while the game itself is drawing; tier changes
	// (a brief rebuild) wait until no race is running underneath.
	graphics.frame(
		frameMs,
		document.visibilityState === "visible",
		mode !== "race" || overlay !== null,
	);
	controls.countdown = mode === "race" && lastWorld?.phase === "countdown";
	const input = controls.poll(dt);
	const local = session.localKart;
	const spectating = session.spectating === true;

	// Who drives the local kart: the player, or the bot brain (attract, after
	// the finish line, spectating).
	const w0 = lastWorld;
	const localDone = (w0?.karts[local]?.finishTick ?? -1) >= 0;
	let send: Input;
	if (mode === "race" && !localDone && !spectating && !AUTOPILOT)
		send = { steer: input.steer, buttons: input.buttons };
	else if (w0) send = botInput(w0, track, local, BOT_SKILL);
	else send = { steer: 0, buttons: 0 };
	session.setInput(send);

	if (!paused) simClock += dt * 1000;
	const { prev, curr, alpha } = session.update(simClock);
	// The lobby's preview race starts over by itself (tick back to 0).
	if (mode === "lobby" && curr.tick < lastTick) {
		tracker.reset();
		itemFx.reset();
	}
	lastTick = curr.tick;
	lastWorld = curr;
	syncTrack();
	const n = curr.karts.length;
	for (let i = 0; i < n; i++) {
		const k = curr.karts[i] as KartState;
		views[i] = interpolateKart(
			prev.karts[i] ?? k,
			k,
			alpha,
			views[i] ?? emptyKartView(),
		);
	}
	views.length = n;
	if (names.length !== n) refreshNames();
	watchRoom(now);

	if (
		staleUntil > 0 &&
		(now > staleUntil ||
			(session.raceId !== undefined
				? raceOf() !== staleRace
				: curr.phase === "countdown" || curr.tick < staleTick))
	)
		staleUntil = 0;
	const fresh = staleUntil === 0;
	// Solo: the worker's restart reports the new race id only after
	// enterRace() ran, so the race on screen is known once frames are fresh
	// (its results and Watch replay ask for it). Online, watchRoom decides.
	if (fresh && !room && mode === "race") shownRace = raceOf();
	// Spectators get no lap/finish callouts for the kart they watch.
	if (fresh) tracker.observe(curr, local, mode === "race" && !spectating);
	// Time attack: over the line, read the run back, check it and send it.
	const taFinish = curr.karts[local]?.finishTick ?? -1;
	if (taActive && fresh && mode === "race" && taFinish >= 0) {
		if (taFinished !== raceOf()) {
			taFinished = raceOf();
			void timeAttack.finish(session, raceOf(), taFinish);
		}
	}
	let startResult: StartResult | null = null;
	if (fresh && mode === "race" && !spectating && !localDone && !paused) {
		startResult = judgeStart(curr, local);
		if (startResult) launch(startResult, local);
		detectImpacts(prev, curr, local);
		itemFx.observe(curr, track, local, dt);
	}

	// Replay: the broadcast takes over the screen; the live session keeps
	// running underneath (the room may already be on its next race).
	const rf: ReplayFrame | null =
		mode === "replay" && replay ? replay.frame(dt) : null;

	// Camera
	let focus = local;
	// Spectators ride along with the kart the HUD shows (session.localKart
	// follows the first human racer).
	// The lobby's preview race is filmed like the title's attract race.
	if (mode === "title" || mode === "lobby") {
		if (now - attractFocusAt > ATTRACT_FOCUS_MS || attractFocus >= n) {
			attractFocus = leaderIndex(curr);
			attractFocusAt = now;
		}
		focus = orbit ? -1 : attractFocus;
	}
	if (mode === "replay") focus = rf?.shot?.target ?? (orbit ? -1 : local);
	const inGarage = overlay === "garage";
	let shown = rf ? rf.views : views;
	const shownLooks = rf ? resultsLooks : currentLooks(n);
	const cheerWorld = rf ? rf.curr : curr;
	cheers.length = cheerWorld.karts.length;
	for (let i = 0; i < cheers.length; i++)
		cheers[i] = (cheerWorld.karts[i]?.finishTick ?? -1) >= 0;
	if (mode === "race") {
		raceNames = names;
		raceLooksShown = shownLooks;
		raceTrack = track;
	}
	if (shownLooks !== paintedLooks) {
		paintedLooks = shownLooks;
		setKartPaints(shownLooks.map((l) => PAINTS[l.paint] ?? 0xffffff));
	}
	const ghostView =
		fresh && mode === "race" && !spectating
			? taActive
				? (timeAttack.ghost?.frame(curr, local, alpha) ?? null)
				: ghost.frame(curr, track, local, alpha, settings.ghost)
			: null;
	if (overlay === "editor" && editor) {
		// The editor: its road in the world, its camera, a kart for scale.
		const wt = editor.world;
		if (wt && wt !== editorShown) {
			editorShown = wt;
			renderer.setTrack(wt);
		}
		const shot = editor.frame(dt, renderer.busy === true, settings.calm);
		const pt = editorShown;
		renderer.render({
			karts: pt ? [showroomKart(pt, 0, editorKart)] : [],
			focus: -1,
			dt,
			camera: shot,
			looks: [playerLooks],
		});
	} else if (inGarage) {
		// Garage: only the player's kart, parked and turning on the grid.
		garageSpin += dt * garageTurn;
		shown = [showroomKart(track, garageSpin, garageKart)];
		focus = 0;
		renderer.render({
			karts: shown,
			focus,
			dt,
			looks: [playerLooks],
			camera: showroomShot(
				track,
				garageKart,
				garage.freeRect(),
				innerWidth,
				innerHeight,
			),
		});
	} else {
		// Rules visuals and the night look follow the world on screen; the
		// headlights rule hides items outside the watched kart's beam.
		const rw = rf ? rf.curr : curr;
		const rt = rf && replay ? replay.track : track;
		renderer.render({
			karts: shown,
			focus,
			dt,
			ghost: ghostView,
			rules: {
				world: rw,
				night: duskLevel(rw, rt),
				focus:
					(mode === "race" || mode === "replay") && focus >= 0
						? (rw.karts[focus] ?? null)
						: null,
			},
			items: rf
				? { prev: rf.prev, curr: rf.curr, alpha: rf.alpha }
				: { prev, curr, alpha },
			camera: rf?.shot?.pose ?? null,
			looks: shownLooks,
			cheer: cheers,
		});
	}

	// Attract mode loops forever.
	if (mode === "title") {
		const t = tracker.time(curr, 0, alpha);
		// restart() is async: ask once per race (retry if it seems lost).
		const again =
			raceOf() !== attractRestartRace || now - attractRestartAt > 2000;
		if ((curr.phase === "finished" || t > ATTRACT_MAX_S) && again) {
			attractRestartRace = raceOf();
			attractRestartAt = now;
			session.restart(seed, settings.items, settings.rules, code);
			tracker.reset();
		}
	}

	// HUD
	const me = curr.karts[local];
	const mv = views[local];
	if (mode === "race" && me && mv && fresh) {
		const racing = curr.phase === "racing" && me.finishTick < 0;
		const score = wrongWayScore(me, track);
		if (racing && !paused && score < -0.35) wrongWayTime += dt;
		else if (score > -0.1 || !racing) wrongWayTime = 0;
		const rec = tracker.records[local];
		hud.update({
			place: me.place,
			total: n,
			lap: Math.max(1, Math.min(curr.laps, me.lap + 1)),
			laps: curr.laps,
			time: tracker.time(curr, local, alpha),
			lapTime: tracker.lapTime(curr, local, alpha),
			best: rec?.best ?? 0,
			kmh: mv.speed * 3.6,
			drift: mv.drift,
			driftLevel: mv.driftLevel,
			boosting: mv.boosting,
			wrongWay: wrongWayTime > 0.7,
		});
		hud.rules.update({
			rules: curr.rules,
			night: isNight(curr, track),
			sparks: me.sparks,
			draft: me.draft,
			glow: me.glow,
			bumpCool: me.bumpCool,
			boost: me.boost,
			surge: me.surge,
			surgeHold: me.surgeHold,
			device: controls.device,
		});
		// Input feel: smooth keys' speed limit, mouse recentre on respawn.
		const vf = me.vx * Math.sin(me.yaw) + me.vz * Math.cos(me.yaw);
		controls.setKartState(
			vf / (VMAX * classTuning(curr.rules.speedClass).speed),
			me.drift !== 0,
			me.grace > lastGrace,
		);
		lastGrace = me.grace;
		steerBar.update(
			settings.mouseSteer &&
				controls.device !== "touch" &&
				!paused &&
				!spectating &&
				!localDone,
			controls.mouse.locked,
			controls.mouse.v,
		);
		hud.item.update({
			enabled: curr.items && !spectating,
			item: me.item,
			roll: me.itemRoll,
			level: curr.rules.power ? me.itemLevel : 0,
			device: controls.device,
		});
		hud.minimap.draw(views, local);
		if (!paused)
			tips.update({
				racing: racing && !spectating && !AUTOPILOT,
				countdown: curr.phase === "countdown" && !spectating && !AUTOPILOT,
				countdownLeft:
					(COUNTDOWN_TICKS - (curr.tick - curr.phaseTick)) / TICK_RATE,
				start: startResult,
				sinceGo: (curr.tick - tracker.raceStartTick) / TICK_RATE,
				accel: (input.buttons & Button.Accel) !== 0,
				reset: (input.buttons & Button.Reset) !== 0,
				speed: mv.speed,
				drift: mv.drift,
				driftLevel: mv.driftLevel,
				boosting: mv.boosting,
				sharpAhead: racing && sharpAhead(track, me.s),
				stuck: me.stuck / TICK_RATE,
				wrongWay: wrongWayTime,
				bump: mv.bump,
				itemHeld: itemFx.heldFor,
				itemUsed: itemFx.used,
				device: controls.device,
				autoAccel: settings.autoAccel,
				dt,
			});
		const status: string[] = [];
		if (room) status.push(`Room ${room}`);
		if (taActive) status.push(timeAttack.statusLine());
		if (spectating)
			status.push(
				net?.lobby
					? "Spectating · the lobby opens after this race"
					: "Spectating · you join the next race",
			);
		// Ping only means something when another human is racing.
		const others = session.roster?.some(
			(r, i) => !r.bot && (spectating || i !== session.localKart),
		);
		if (others && typeof session.ping === "number")
			status.push(`${Math.round(session.ping)} ms`);
		hud.status(status.join(" · "));

		// Never swap to results underneath the settings overlay. Online, the
		// pause menu holds nothing (the race runs on): it gives way to them,
		// or the room's lobby would come first and skip them.
		const resultsDue =
			(finishAt > 0 && now - finishAt > RESULTS_DELAY_MS) ||
			(curr.phase === "finished" && finishAt === 0 && tracker.started);
		if (resultsDue && room && overlay === "pause") closePause();
		if (resultsDue && !overlay) showResults();
	}
	if (mode === "replay" && replay) {
		const shot = rf?.shot;
		replayScreen.update({
			status: replay.status,
			time: replay.time,
			duration: replay.duration,
			complete: replay.complete,
			buffering: replay.buffering,
			playing: replay.playing,
			speed: replay.speed,
			followMe: replay.followMe,
			canFollow: replay.local >= 0,
			world: rf?.curr ?? null,
			names: resultsNames,
			focus: shot?.target ?? -1,
			rival: shot?.rival ?? -1,
			local: replay.local,
		});
	}
	if (mode === "results" && now > resultsRefreshAt) {
		resultsRefreshAt = now + 250;
		updateResults();
	}

	// Audio
	audio.setMusic(musicFor(curr, local, mv));
	const fv = focus >= 0 ? (shown[focus] ?? null) : null;
	audio.update({
		listener: fv,
		player: fv,
		throttle:
			mode === "race" && !localDone
				? input.buttons & Button.Accel
					? 1
					: 0.15
				: 1,
		karts: shown,
		self: focus,
	});

	// FPS
	fpsFrames++;
	if (now - fpsAt >= 500) {
		fps = (fpsFrames * 1000) / (now - fpsAt);
		fpsFrames = 0;
		fpsAt = now;
		checkSlow(now);
	}
	hud.fps(
		settings.showFps,
		fps,
		settings.showFps ? `${gpuLabel} · ${graphics.label()}` : gpuLabel,
	);
	perf?.end(renderer.stats?.());
}
/**
 * If the title runs below SLOW_FPS for a few seconds, the browser is almost
 * always drawing without the GPU (hardware acceleration off or blocked).
 * Some browsers hide the GPU's name, so measure instead and say so, once.
 */
const SLOW_FPS = 20;
let slowWindows = 0;
let slowNoticed = false;
function checkSlow(now: number) {
	if (
		slowNoticed ||
		mode !== "title" ||
		document.visibilityState !== "visible"
	) {
		slowWindows = 0;
		return;
	}
	if (now - readyAt < 3000 || renderer.busy) return;
	// Below ~4 fps the page is being throttled (occluded window), not slow.
	slowWindows = fps < SLOW_FPS && fps >= 4 ? slowWindows + 1 : 0;
	if (slowWindows < 4) return;
	slowNoticed = true;
	const rate = `Running at ${Math.round(fps)} fps.`;
	const noGpu =
		"Your browser may be drawing without the GPU: turn on hardware acceleration (Settings → System), then restart the browser.";
	// Not on Low yet: that comes first (Auto switches by itself).
	if (graphics.tier !== "low" && graphics.auto) {
		graphics.forceLow();
		title.showNotice(
			`${rate} Graphics are on Low now. If it stays slow: ${noGpu}`,
		);
	} else if (graphics.tier !== "low")
		title.showNotice(`${rate} Low graphics may help.`, {
			label: "Use Low",
			run: () => {
				settings.graphics = "low";
				saveSettings(settings);
				settingsScreen.refresh();
				graphics.changed();
			},
		});
	else title.showNotice(`${rate} ${noGpu}`);
	console.warn(
		`slipstream: slow rendering (${Math.round(fps)} fps), likely no hardware acceleration`,
	);
}
requestAnimationFrame(frame);
audio.setEngineMix(0.35);
